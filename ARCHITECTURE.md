# Tomato — System Architecture

Tomato is a modular, production-grade food delivery backend designed for **50,000+ orders/day** in a single city with strict correctness guarantees: **zero double assignments**, **zero rider capacity violations**, **high-frequency GPS scaling**, **realtime SSE tracking**, and **grounded AI support**.

---

## 1. High-Level Topology

API and background workers run as **separate processes from the same codebase**. PostgreSQL is the single source of truth; Redis accelerates GEO discovery, online tracking, Pub/Sub fan-out, and BullMQ job queuing.

```mermaid
flowchart LR
    C[Customer App] -->|HTTPS + JWT + Idempotency-Key| API[API Process - src/server.ts]
    R[Restaurant App] -->|HTTPS + JWT| API
    D[Rider App - 5s GPS pings] -->|HTTPS + JWT| API
    P[Payment Provider] -->|HMAC-SHA256 Webhook| API

    API -->|ACID Tx + FOR UPDATE| PG[(PostgreSQL 16)]
    API -->|GEOADD / ZADD / HSET| RD[(Redis 7)]
    API -->|Enqueue dispatch job| Q[BullMQ Queue]
    Q --> WK[Worker Process - src/worker.ts]
    WK -->|GEOSEARCH nearby online riders| RD
    WK -->|FOR UPDATE offers / expiry / sweep| PG
    WK -->|Publish assignment events| RD
    API -->|Redis Pub/Sub -> SSE| C
    API -->|Redis Pub/Sub -> SSE| D
```

---

## 2. Core Architectural Modules

| Module | Path | Responsibility |
| --- | --- | --- |
| Config & Infra | `src/config/` | Zod-validated env (fails fast on weak prod secrets), Prisma singleton, Redis clients, Pino JSON logger |
| Auth & RBAC | `src/modules/auth/`, `src/middleware/auth.ts` | JWT (`HS256`), bcrypt hashing, role guards (`CUSTOMER`, `RESTAURANT`, `RIDER`, `ADMIN`) |
| Catalog | `src/modules/catalog/` | Restaurant & menu management, authoritative server pricing |
| Orders & State Machine | `src/modules/orders/` | Idempotent order creation, legal transition graph, `OrderStatusHistory`, expired key cleanup |
| Payments | `src/modules/payments/` | Raw-body HMAC-SHA256 webhook verification (before Zod parse), replay protection, Decimal cent check |
| Rider Location | `src/modules/riders/` | High-frequency Redis GEO pipeline, 60s offline detection, `GEORADIUS` fallback for Redis 6.0 |
| Dispatch Engine | `src/modules/dispatch/` | BullMQ async dispatch, strict lock hierarchy, 30s offer TTL, route batching, surge-aware radius |
| Worker | `src/worker.ts` | Consumes `tomato-dispatch`, runs 5s recovery sweep & periodic idempotency cleanup |
| Realtime Tracking | `src/modules/tracking/` | SSE (`GET /api/orders/:id/track`) with subscribe-before-snapshot, heartbeats, `Last-Event-ID` |
| Analytics & AI Support | `src/modules/analytics/`, `src/modules/support/` | Grounded tool calls, fail-closed ownership, delay classification, deterministic fallback |
| Eval Hooks | `src/modules/eval/` | `POST /api/eval/actors` gated by `ENABLE_EVAL_ENDPOINTS` |

---

## 3. Data Consistency & Concurrency Design

### Source of Truth & Database Backstops
All critical state lives in PostgreSQL (`prisma/schema.prisma` + `prisma/migrations/20261221000000_init/migration.sql`) backed by **partial unique indexes**:
- `delivery_assignments_one_active_per_order_idx`: `UNIQUE (order_id) WHERE status = 'ACTIVE'`
- `delivery_offers_one_accepted_per_order_idx`: `UNIQUE (order_id) WHERE status = 'ACCEPTED'`
- `delivery_offers_one_pending_per_order_idx`: `UNIQUE (order_id) WHERE status = 'PENDING'`
- `CHECK (capacity > 0)` on `riders` and `CHECK (quantity > 0)` on `order_items`

### Deadlock-Free Lock Hierarchy
Every dispatch, acceptance, and expiry transaction acquires PostgreSQL row-level locks (`SELECT ... FOR UPDATE`) in one **strict global order**:

1. `orders` row
2. `riders` row
3. `delivery_offers` row

This guarantees:
- **No double assignment:** Concurrent workers serialize on the `orders` row; the second sees an existing `ACTIVE` assignment or `PENDING` offer and exits cleanly.
- **No capacity violation:** Concurrent acceptances by the same rider serialize on the `riders` row, recount `ACTIVE` assignments inside PostgreSQL, and reject excess attempts with `409 RIDER_AT_CAPACITY`.
- **Safe accept vs. expiry race:** Both lock `orders → riders → delivery_offers` and run a conditional `UPDATE ... WHERE id = $offerId AND status = 'PENDING' AND expires_at > (NOW() AT TIME ZONE 'UTC')` (or `<=` for expiry). Because Prisma stores UTC wall-clock values in `TIMESTAMP(3)` (without time zone), comparing against `(NOW() AT TIME ZONE 'UTC')` guarantees accuracy in every database session timezone.
- **Late acceptance:** Always returns HTTP `409 OFFER_EXPIRED`, persists `EXPIRED`, creates no assignment, and triggers dispatch to the next eligible rider.

### In-Flight Load Balancing, Batching & Surge
- `tryCreateOfferForCandidate` checks `activeCount + pendingOfferCount < rider.capacity` under the `riders` lock to prevent offer-flooding nearest riders during bursts.
- **Route batching** (`batching.ts`) prioritizes pairing a 2nd `READY` order onto an online rider with 1 active order on a tight pickup/dropoff corridor (`2 km` pickup, `3 km` dropoff defaults).
- **Surge awareness** (`surge.ts`) computes live demand/supply ratios (`NORMAL`/`MODERATE`/`HIGH`/`CRITICAL`), expanding the dispatch radius automatically during spikes (`GET /api/dispatch/surge`).

---

## 4. Scalability: Rider Locations & Realtime Tracking

### Write-Scalable Location Ingestion
- Riders ping `POST /api/riders/:id/location` every 5 seconds.
- **Zero PostgreSQL writes per ping:** each update executes one Redis pipeline (`GEOADD riders:geo`, `ZADD riders:last_seen`, `HSET riders:meta:<riderId>` with TTL).
- Riders silent for `> 60s` are excluded from `GEOSEARCH` candidates and pruned periodically by the worker.
- Active order IDs per rider are cached in `riders:active_orders:<riderId>` and reconciled from PostgreSQL on API startup, worker startup, and every 5-second sweep (non-destructive `SADD` + verified stale pruning) so SSE updates recover automatically after crashes.

### Realtime Tracking (SSE + Redis Pub/Sub)
- `GET /api/orders/:id/track` authorizes first (`CUSTOMER` owner, assigned `RIDER`, or `ADMIN`).
- **Subscribe-before-snapshot:** Subscribes to `order:track:<orderId>` before reading the authoritative snapshot (buffering in-flight messages) so no events are dropped on connect.
- Recomputes Haversine ETA deterministically whenever rider coordinates change.
- Emits periodic `heartbeat` events, supports `Last-Event-ID` reconnects, and unsubscribes immediately on socket close.

---

## 5. Security & Failure Recovery

- **Idempotency:** `POST /api/orders` requires `Idempotency-Key`, hashes canonical payloads with SHA-256, catches concurrent `P2002` collisions to replay the committed response, returns `409` on payload conflicts, and purges expired rows via indexed `findMany` + `deleteMany`.
- **Payment webhook security:** Raw bytes captured via `express.json({ verify })`. HMAC-SHA256 (`timingSafeEqual`) and timestamp tolerance are verified **before** Zod body parsing so forged payloads always return `401` without leaking schema details. Event replay is blocked atomically by `@unique event_id` (`409`); amounts are matched using exact `Prisma.Decimal` cent math (`422`).
- **AI support grounding:** `POST /api/support/ask` enforces fail-closed role/ownership checks before running any other tool, calls explicit DB-backed tools, classifies delays from real timestamps (noting when live traffic feeds are absent), and falls back deterministically when no LLM API key is set.
- **Worker crash recovery:** BullMQ retries with exponential backoff, deterministic `jobId`s prevent duplicate jobs, and a 5-second worker recovery sweep expires overdue offers and re-enqueues stuck `READY` orders.
- **Graceful shutdown:** Both `server.ts` and `worker.ts` handle `SIGINT`/`SIGTERM`, stop accepting work, clear timers, and drain connections.

---

## 6. Deployment Topology

- **Docker Compose:** `docker-compose.yml` provisions `postgres:16-alpine` (persistent volume), `redis:7-alpine` (AOF enabled), `api` (runs `prisma migrate deploy && node dist/server.js`), and `worker` (`node dist/worker.js`).
- **One-click cloud blueprint:** `render.yaml` defines equivalent managed PostgreSQL, Redis/Key Value, API web service, and background worker services.
- **Required production env vars:** `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET` (≥ 32 chars, no placeholders), `PAYMENT_WEBHOOK_SECRET`, and `ENABLE_EVAL_ENDPOINTS` (`true` only while automated evaluation runs).
