# Tomato — Food Delivery Backend

A production-quality, modular food delivery backend built with **Node.js**, **TypeScript**, **Express.js**, **PostgreSQL + Prisma ORM**, **Redis (GEO, Pub/Sub, caching)**, **BullMQ**, **Server-Sent Events (SSE)**, **JWT RBAC**, **Zod**, **Swagger/OpenAPI**, **Jest + Supertest**, and **Docker Compose**.

PostgreSQL is the **single source of truth** for all orders, payments, offers, assignments, and rider capacity. Redis accelerates candidate discovery (GEO), online status tracking, and realtime SSE event distribution (Pub/Sub).

---

## Architecture Overview

```mermaid
flowchart TD
    C[Customer / Mobile App] -->|JWT + Idempotency-Key| API[Express API Process]
    R[Restaurant Dashboard] -->|JWT| API
    D[Rider App - 5s GPS pings] -->|JWT| API
    PGW[Payment Gateway] -->|HMAC-SHA256 Webhook| API

    API -->|Transactional Writes & Row Locks| PG[(PostgreSQL + Prisma)]
    API -->|GEOADD / ZADD / HSET| RD[(Redis GEO & Pub/Sub)]
    API -->|Enqueue Dispatch Job| Q[BullMQ Queue]
    Q -->|Async Jobs| WK[Dispatch Worker Process]
    WK -->|GEOSEARCH nearby online riders| RD
    WK -->|FOR UPDATE offer creation / expiry| PG
    API -->|SSE /api/orders/:id/track| SUB[Redis Pub/Sub Subscriber]
    RD --> SUB
    WK -->|Publish assignment events| RD
```

Both the **API server** (`src/server.ts`) and the **background dispatch worker** (`src/worker.ts`) run as separate processes from the same codebase.

---

## Technology Stack

- **Runtime:** Node.js 20+ with TypeScript (`strict: true`)
- **HTTP Framework:** Express 4 with Helmet, CORS, rate limiting, structured logging (Pino)
- **Database:** PostgreSQL 16 + Prisma ORM 5 (normalized schema + partial unique indexes)
- **Cache / GEO / PubSub / Queue:** Redis 7 + ioredis + BullMQ 5
- **Realtime:** Server-Sent Events (SSE) with Redis Pub/Sub, heartbeats, reconnect support (`Last-Event-ID`)
- **Validation & Security:** Zod, JWT (`HS256`), bcryptjs, HMAC-SHA256 timing-safe webhook verification
- **Docs:** OpenAPI 3.0 served via Swagger UI at `/docs` (raw spec at `/docs.json`)
- **Testing:** Jest, ts-jest, Supertest
- **Containerization:** Multi-stage `Dockerfile` + `docker-compose.yml`

---

## Folder Structure

```text
Tomato/
├── prisma/
│   ├── schema.prisma                    # Normalized models, relations, indexes, enums
│   └── migrations/
│       └── 20261221000000_init/
│           └── migration.sql            # Initial SQL + partial unique indexes & CHECKs
├── src/
│   ├── config/                          # Env validation (Zod), Prisma, Redis, Pino logger
│   ├── common/                          # AppError hierarchy, responses, Haversine & ETA
│   ├── middleware/                      # JWT auth/RBAC, Zod validation, rate limit, errors
│   ├── modules/
│   │   ├── auth/                        # Register, login, profile (/api/auth/*)
│   │   ├── catalog/                     # Restaurants, menu items, customers
│   │   ├── orders/                      # Idempotent order creation & state machine
│   │   ├── payments/                    # HMAC-SHA256 webhook & replay protection
│   │   ├── riders/                      # Redis GEO ingestion, 60s offline check, offers
│   │   ├── dispatch/                    # BullMQ queue, locking engine, recovery sweep
│   │   ├── tracking/                    # SSE streaming backed by Redis Pub/Sub
│   │   ├── analytics/                   # Grounded order delay classification
│   │   ├── support/                     # Grounded AI support + tool calls + fallback
│   │   └── eval/                        # POST /api/eval/actors (env-gated)
│   ├── docs/openapi.ts                  # OpenAPI 3.0 specification
│   ├── app.ts                           # Express app factory (captures rawBody)
│   ├── server.ts                        # API process entrypoint + graceful shutdown
│   └── worker.ts                        # BullMQ worker entrypoint + recovery sweep
├── tests/
│   ├── unit/                            # Pure unit tests (no DB/Redis needed)
│   └── integration/                     # E2E, concurrency, and 100-rider/300-order stress
├── Dockerfile
├── docker-compose.yml
└── .env.example
```

---

## Setup & Local Development

### Option 1: Docker Compose (Recommended)

```bash
cp .env.example .env
docker compose up --build
```

Services started:
- `postgres` (`localhost:5432`)
- `redis` (`localhost:6379`)
- `api` (`http://localhost:3000`, Swagger UI at `http://localhost:3000/docs`, health at `http://localhost:3000/health`) — automatically runs `prisma migrate deploy` on startup
- `worker` (separate BullMQ dispatch & recovery process)

### Option 2: Run Locally Against PostgreSQL & Redis

```bash
npm install
cp .env.example .env
npx prisma generate
npx prisma migrate deploy
npm run build

# Terminal 1 — API server
npm start

# Terminal 2 — Dispatch worker
npm run start:worker
```

For hot-reloading development:
```bash
npm run dev
npm run dev:worker
```

---

## Environment Variables

See [`.env.example`](.env.example) for the complete list:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | API HTTP port |
| `DATABASE_URL` | `postgresql://tomato:tomato@localhost:5432/tomato?schema=public` | PostgreSQL connection string |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection string |
| `JWT_SECRET` | *(required, ≥32 chars in prod)* | HS256 signing secret (placeholders rejected in production) |
| `JWT_EXPIRES_IN` | `24h` | JWT expiry duration |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 webhook signing secret |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | `300` | Replay timestamp tolerance window |
| `RIDER_OFFLINE_THRESHOLD_SECONDS` | `60` | Silence duration after which riders are offline |
| `DISPATCH_SEARCH_RADIUS_KM` | `5` | Initial GEOSEARCH radius |
| `DISPATCH_MAX_SEARCH_RADIUS_KM` | `15` | Expanded fallback GEOSEARCH radius |
| `DISPATCH_OFFER_TTL_SECONDS` | `30` | Offer acceptance timeout |
| `DISPATCH_WORKER_CONCURRENCY` | `10` | Parallel BullMQ jobs per worker |
| `DISPATCH_MAX_ATTEMPTS` | `20` | Max retry attempts when no rider is available |
| `ENABLE_BATCH_DISPATCH` | `true` | Prioritizes pairing compatible 2nd orders on matching corridors |
| `DISPATCH_BATCH_MAX_PICKUP_KM` | `2` | Max pickup distance between batched orders |
| `DISPATCH_BATCH_MAX_DROPOFF_KM` | `3` | Max dropoff distance between batched orders |
| `IDEMPOTENCY_RETENTION_HOURS` | `24` | Retention period for `IdempotencyRecord` entries before cleanup |
| `IDEMPOTENCY_CLEANUP_INTERVAL_MS` | `300000` | Worker interval (ms) for purging expired idempotency records |
| `AI_PROVIDER` | `fallback` | `fallback`, `openai`, or `gemini` |
| `OPENAI_API_KEY` / `GEMINI_API_KEY` | `""` | Optional external LLM credentials |
| `ENABLE_EVAL_ENDPOINTS` | `false` | Enables `POST /api/eval/actors` (set `true` only for evaluation) |

---

## API Contract

Swagger UI is available at **`/docs`** and the raw OpenAPI JSON at **`/docs.json`**.

### Exact Required Endpoints

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `POST` | `/api/orders` | `CUSTOMER` | Requires `Idempotency-Key`; server calculates total; returns `{ id, status, total, ... }` |
| `GET` | `/api/orders/:id` | Owner / Assigned Rider / Restaurant / Admin | Order details, history, assignment, ETA |
| `POST` | `/api/orders/:id/status` | Role-scoped | Enforces state machine & payment gate; records `OrderStatusHistory`; enqueues BullMQ on `READY` |
| `GET` | `/api/orders/:id/track` | Owner / Assigned Rider / Admin | SSE live stream (`text/event-stream`) |
| `POST` | `/api/riders/:id/location` | `RIDER` (self) / `ADMIN` | Stores coordinates in Redis GEO (no per-ping PG write) |
| `GET` | `/api/riders/:id/offers` | `RIDER` (self) / `ADMIN` | Returns `{ "offers": [{ "offer_id": "...", "order_id": "..." }] }` |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | `RIDER` (self) / `ADMIN` | Atomic accept with strict row locking & capacity check |
| `POST` | `/api/payments/webhook` | `X-Signature` HMAC | Raw-body HMAC-SHA256 verification, replay & amount checks |
| `POST` | `/api/support/ask` | Authenticated | Grounded tool calls + delay classifier + optional LLM |
| `POST` | `/api/eval/actors` | Env-gated | Only when `ENABLE_EVAL_ENDPOINTS=true` |

### Additional Supporting Endpoints

- `GET /health` — PostgreSQL & Redis readiness check
- `GET /api/dispatch/surge?lat=<lat>&lng=<lng>` — Live demand/supply ratio, surge level (`NORMAL` / `MODERATE` / `HIGH` / `CRITICAL`), multiplier, and effective dispatch search radius
- `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`
- `GET /api/restaurants`, `GET /api/restaurants/:id`, `PATCH /api/restaurants/:id`, `POST /api/restaurants/:id/items`
- `GET /api/customers/:id`

### Error Format

All errors return a consistent JSON structure:

```json
{
  "success": false,
  "error": {
    "code": "ERROR_CODE",
    "message": "Human-readable message"
  }
}
```

---

## Authentication Example

```bash
# Register a customer
curl -X POST http://localhost:3000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{
    "email": "alice@example.com",
    "password": "Password123!",
    "name": "Alice",
    "role": "CUSTOMER"
  }'

# Place an idempotent order
curl -X POST http://localhost:3000/api/orders \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Idempotency-Key: order-001" \
  -H "Content-Type: application/json" \
  -d '{
    "restaurantId": "<RESTAURANT_UUID>",
    "items": [{ "menuItemId": "<ITEM_UUID>", "quantity": 2 }]
  }'
```

---

## Payment Webhook Signing Example

Signature format: `X-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256>` computed over `<t>.<raw_http_body>`.

```bash
BODY='{"id":"evt_001","type":"payment.succeeded","data":{"order_id":"<ORDER_UUID>","amount":200}}'
TS=$(date +%s)
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "whsec_aiopen_r2_test" | awk '{print $2}')

curl -X POST http://localhost:3000/api/payments/webhook \
  -H "Content-Type: application/json" \
  -H "X-Signature: t=${TS},v1=${SIG}" \
  -d "$BODY"
```

Security checks performed on every webhook:
- Exact raw request bytes captured via `express.json({ verify })`
- `crypto.timingSafeEqual` signature comparison
- Configurable timestamp tolerance (`PAYMENT_WEBHOOK_TOLERANCE_SECONDS`)
- Unique constraint on `payment_webhook_events.event_id` rejects replays with HTTP `409`
- Exact amount match against server-computed `order.total` inside the transaction (`422` on mismatch)

---

## Dispatch Workflow & Concurrency / Locking Strategy

### Workflow
1. Restaurant transitions an order `ACCEPTED → READY` via `POST /api/orders/:id/status`.
2. Inside the HTTP handler, **no dispatch logic runs synchronously**. After committing the status change, a BullMQ job (`dispatch-<orderId>-attempt-1`) is enqueued.
3. The separate **worker process** consumes the job, searches Redis GEO for online riders within `DISPATCH_SEARCH_RADIUS_KM` (expanding to `DISPATCH_MAX_SEARCH_RADIUS_KM`), sorts by distance, and creates a `PENDING` `DeliveryOffer` with a 30-second expiry.
4. A delayed `expire-offer` job is scheduled for `DISPATCH_OFFER_TTL_SECONDS` (30s). If the rider does not accept in time, the offer atomically transitions to `EXPIRED` and the worker immediately dispatches the next eligible rider.
5. A periodic **5-second recovery sweep** in the worker expires overdue offers and re-enqueues any `READY` orders without an active assignment or pending offer, ensuring crash safety even if a queue job is lost.

### Locking Hierarchy (Deadlock-Free)
Every critical transaction in `DispatchService` acquires PostgreSQL row-level `FOR UPDATE` locks in the **exact same global order**:

1. `orders` (`SELECT ... FROM orders WHERE id = $orderId FOR UPDATE`)
2. `riders` (`SELECT ... FROM riders WHERE id = $riderId FOR UPDATE`)
3. `delivery_offers` (`SELECT ... FROM delivery_offers WHERE id = $offerId FOR UPDATE`)

This guarantees:
- **No duplicate offers/assignments from parallel workers:** Both lock the `orders` row first; the loser sees an active `PENDING` offer or `ACTIVE` assignment and exits.
- **No rider capacity violations:** Concurrent acceptances by the same rider contend on the same `riders` row `FOR UPDATE`, recount `delivery_assignments WHERE status = 'ACTIVE'` inside the transaction, and reject with `409 RIDER_AT_CAPACITY`.
- **Safe accept vs. expiry race:** Both lock `orders → riders → delivery_offers` and execute conditional SQL `UPDATE delivery_offers SET status = ... WHERE id = $offerId AND status = 'PENDING' AND expires_at > (NOW() AT TIME ZONE 'UTC')` (or `<= (NOW() AT TIME ZONE 'UTC')` for expiry). Only one update can affect 1 row.
- **Timezone-safe DB clock:** Because Prisma stores `DateTime` values as UTC wall-clock timestamps in PostgreSQL `TIMESTAMP(3)` (without time zone), every raw SQL expiry comparison uses `(NOW() AT TIME ZONE 'UTC')` rather than session-local `NOW()`, preventing false early expirations when PostgreSQL runs in a non-UTC timezone (e.g. `Asia/Calcutta` +05:30).
- **Late acceptance guarantee:** Any acceptance arriving after `expires_at` transitions the offer to `EXPIRED`, creates **no** `DeliveryAssignment`, and returns HTTP `409 OFFER_EXPIRED`.
- **Duplicate queue job / retry safety:** Initial jobs use deterministic BullMQ `jobId` (`dispatch-${orderId}-attempt-${attempt}`), and every worker execution checks existing `ACTIVE` assignments and active `PENDING` offers under the `orders` row lock before creating an offer.
- **In-flight pending-offer load balancing:** `tryCreateOfferForCandidate` checks `activeCount + pendingOfferCount < rider.capacity` under `riders FOR UPDATE`, preventing burst traffic from flooding the nearest riders while idle riders wait.
- **Route batching (`src/modules/dispatch/batching.ts`):** When `ENABLE_BATCH_DISPATCH=true`, `dispatchOrder` prioritizes online riders carrying exactly 1 active order with spare capacity whose existing pickup/dropoff corridor falls within `DISPATCH_BATCH_MAX_PICKUP_KM` (`2 km`) and `DISPATCH_BATCH_MAX_DROPOFF_KM` (`3 km`), while preserving full `Order → Rider` row locking and capacity checks.
- **Surge-aware assignment (`src/modules/dispatch/surge.ts`):** Evaluates unassigned `READY` orders vs. online nearby riders (`NORMAL` ≤ 1.0 → `1.0x`, `MODERATE` ≤ 2.0 → `1.25x` / +2km, `HIGH` ≤ 3.5 → `1.5x` / +5km, `CRITICAL` > 3.5 → `2.0x` / +8km), automatically expanding the search radius capped at `DISPATCH_MAX_SEARCH_RADIUS_KM`. Exposed live at `GET /api/dispatch/surge`.
- **Redis active-order cache recovery:** `dispatchService.reconcileActiveOrderCache()` runs on API startup, worker startup, and every 5-second worker recovery sweep. PostgreSQL `delivery_assignments (status = 'ACTIVE')` is the source of truth: missing IDs are restored via `SADD`, and extra Redis members are removed only after double-checking PostgreSQL so in-flight commits are never dropped.
- **Idempotency retention & cleanup:** `IdempotencyRecord` rows expire after `IDEMPOTENCY_RETENTION_HOURS` (default `24h`). The worker periodically purges only expired records in bounded indexed batches (`prisma.idempotencyRecord.findMany` + `deleteMany` using `expires_at` index). Unexpired active records are never deleted.

### Database Backstops (Partial Unique Indexes)
Defined in `prisma/migrations/20261221000000_init/migration.sql`:
- `delivery_assignments_one_active_per_order_idx`: `UNIQUE (order_id) WHERE status = 'ACTIVE'`
- `delivery_offers_one_accepted_per_order_idx`: `UNIQUE (order_id) WHERE status = 'ACCEPTED'`
- `delivery_offers_one_pending_per_order_idx`: `UNIQUE (order_id) WHERE status = 'PENDING'`
- `CHECK (capacity > 0)` on `riders` and `CHECK (quantity > 0)` on `order_items`

---

## Rider Location Architecture

- Riders ping `POST /api/riders/:id/location` every ~5 seconds.
- Locations are written via a single Redis pipeline to:
  - `riders:geo` (`GEOADD` — longitude, latitude, riderId)
  - `riders:last_seen` (`ZADD` — timestampMs, riderId)
  - `riders:meta:<riderId>` (`HSET` — lat, lng, lastSeenAtMs with TTL)
- **No PostgreSQL write occurs on every ping.**
- Riders with `now - lastSeenAtMs > RIDER_OFFLINE_THRESHOLD_SECONDS` (60s) are filtered out of `GEOSEARCH` results (with automatic `GEORADIUS` fallback on Redis 6.0.x) and pruned by the worker.

---

## Realtime Tracking (SSE)

Connect using `curl` or browser `EventSource`:

```bash
curl -N http://localhost:3000/api/orders/<ORDER_UUID>/track \
  -H "Authorization: Bearer <CUSTOMER_RIDER_OR_ADMIN_TOKEN>"
```

- **Authorization:** Only the owning customer, the assigned rider, or an `ADMIN` may connect (`403` otherwise).
- **Subscribe-before-snapshot:** Subscribes to Redis Pub/Sub channel `order:track:<orderId>` before reading the authoritative snapshot (buffering in-flight events) so zero events are dropped on connect.
- **Reconnect support:** Emits `retry: 3000` and honors `Last-Event-ID`, returning a fresh snapshot including `reconnectedFromEventId`.
- **Heartbeats & cleanup:** Emits `heartbeat` events every `SSE_HEARTBEAT_INTERVAL_MS` (default 15s); unsubscribes and closes the Redis subscriber immediately on client disconnect.
- **Consistent Event Schema:**

  `event: tracking`
  ```json
  {
    "eventId": "uuid",
    "eventType": "snapshot | order.status_changed | assignment.created | rider.location_updated | eta.updated",
    "orderId": "uuid",
    "orderStatus": "PLACED | ACCEPTED | READY | PICKED_UP | DELIVERED | CANCELLED",
    "riderId": "uuid | null",
    "riderLocation": { "lat": 28.6139, "lng": 77.209 } | null,
    "etaMinutes": 12 | null,
    "timestamp": "2026-12-22T09:00:00.000Z"
  }
  ```
  (`snapshot` events also include `"reconnectedFromEventId": "<Last-Event-ID> | null"`.)

  `event: heartbeat`
  ```json
  {
    "orderId": "uuid",
    "timestamp": "2026-12-22T09:00:15.000Z"
  }
  ```

- ETA is computed deterministically from actual rider coordinates, restaurant location, and delivery destination using Haversine distance (`src/common/geo.ts`) and recalculated on every rider location update.

---

## AI Support & Delay Classification

`POST /api/support/ask` always executes explicit backend tool functions before generating a response:
- `get_order_details(order_id, customer_id)`
- `get_order_status(order_id)`
- `get_rider_location(order_id)`
- `calculate_delivery_eta(order_id)`
- `get_order_timeline(order_id)`
- `classify_order_delay(order_id)`

Delay categories: `PAYMENT_DELAY`, `RESTAURANT_PREP_DELAY`, `RIDER_UNAVAILABILITY`, `DISPATCH_DELAY`, `TRAFFIC_DELAY`, `ON_TIME`, and `UNKNOWN`. When `AI_PROVIDER=openai` or `gemini` with a valid API key, the LLM only summarizes retrieved JSON tool outputs. When unset, a deterministic grounded synthesizer runs so core features and tests require zero external API keys.

---

## Testing

```bash
# Fast unit tests (no DB/Redis required)
npm run test:unit

# Full integration & concurrency tests (requires running PostgreSQL + Redis)
npm run test:integration

# 100 riders / 300 orders stress simulation (requires running PostgreSQL + Redis)
npm run test:stress

# TypeScript typecheck & production build
npm run typecheck
npm run build

# Live load simulator (requires API + Worker + PostgreSQL + Redis running)
npm run simulate
```

---

## Live Simulator & Actual Measured Results

Run `npm run simulate` against a running API + worker stack (with `ENABLE_EVAL_ENDPOINTS=true` and `RATE_LIMIT_MAX_REQUESTS` raised for single-IP simulation).

**Actual measured run** (freshly truncated PostgreSQL 14 + flushed Redis 6.0.16, separate compiled `dist/server.js` and `dist/worker.js`, `100` moving riders, `capacity=2`, `10` restaurants, `100` customers, `250` orders, `5000ms` GPS ping interval, `15%` intentional offer-ignore rate, `DISPATCH_OFFER_TTL_SECONDS=8`, `DISPATCH_WORKER_CONCURRENCY=15`):

| Metric | Measured Value |
| --- | ---: |
| Elapsed time | `34.45 s` |
| Location pings sent | `600` |
| Orders created | `250` |
| Orders assigned | `250` |
| Orders unassigned | `0` |
| Duplicate active assignments | `0` |
| Duplicate accepted offers | `0` |
| Rider capacity violations | `0` |
| Expired offers | `41` |
| Successful deliveries | `250` |
| Average dispatch latency (`assignedAt - readyAt`) | `7,379.6 ms` |
| P50 dispatch latency | `6,616 ms` |
| P95 dispatch latency | `13,750 ms` |
| Accept `200` / `409` responses | `250` / `0` |

**Docker verification note:** `docker-compose.yml` configures PostgreSQL 16, Redis 7, API, and Worker with health checks and a persistent volume (`JWT_SECRET` required via `${JWT_SECRET:?...}`). Because Docker CLI is not installed in the development environment used for this run, verify container startup on a Docker-enabled host with:

```bash
docker compose config
docker compose build
docker compose up -d
docker compose ps
```

---

## Known Limitations

- ETA uses great-circle Haversine distance with a configurable average speed rather than live road-network routing or traffic feeds.
- SSE horizontal scaling works via Redis Pub/Sub across multiple API instances, though very high fan-out could further benefit from a shared Redis subscriber multiplexer per process instead of one dedicated subscriber per stream.
- Eval endpoint (`POST /api/eval/actors`) should be disabled (`ENABLE_EVAL_ENDPOINTS=false`) in real production deployments.
