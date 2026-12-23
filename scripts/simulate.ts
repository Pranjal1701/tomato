import crypto from 'crypto';
import dotenv from 'dotenv';
import { PrismaClient } from '@prisma/client';

dotenv.config();

const API_URL = (process.env.SIM_API_URL ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';

const NUM_RIDERS = Number(process.env.SIM_RIDERS ?? 100);
const NUM_RESTAURANTS = Number(process.env.SIM_RESTAURANTS ?? 10);
const NUM_CUSTOMERS = Number(process.env.SIM_CUSTOMERS ?? 100);
const NUM_ORDERS = Number(process.env.SIM_ORDERS ?? 250);
const RIDER_CAPACITY = Number(process.env.SIM_RIDER_CAPACITY ?? 2);
const DURATION_SECONDS = Number(process.env.SIM_DURATION_SECONDS ?? 60);
const PING_INTERVAL_MS = Number(process.env.SIM_PING_INTERVAL_MS ?? 5000);
const EXPIRE_PROBABILITY = Number(process.env.SIM_EXPIRE_PROBABILITY ?? 0.15);
const NEAR_LAT = Number(process.env.SIM_NEAR_LAT ?? 28.6139);
const NEAR_LNG = Number(process.env.SIM_NEAR_LNG ?? 77.209);

interface RiderActor {
  id: string;
  token: string;
  capacity: number;
  lat: number;
  lng: number;
  dLat: number;
  dLng: number;
}

interface RestaurantActor {
  id: string;
  token: string;
  menuItemId: string;
}

interface CustomerActor {
  id: string;
  token: string;
}

interface OrderState {
  id: string;
  total: number;
  restToken: string;
  assignedRiderId?: string;
  assignedRiderToken?: string;
  pickedUpAt?: number;
  delivered?: boolean;
  readyAtMs?: number;
  assignedAtMs?: number;
}

const prisma = new PrismaClient();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function signWebhook(rawBody: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${ts}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function apiJson<T>(
  path: string,
  options?: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  },
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...options?.headers,
  };
  if (options?.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  const rawBody =
    options?.body === undefined
      ? undefined
      : typeof options.body === 'string'
        ? options.body
        : JSON.stringify(options.body);

  const res = await fetch(`${API_URL}${path}`, {
    method: options?.method ?? 'GET',
    headers,
    body: rawBody,
  });

  const text = await res.text();
  let data: T;
  try {
    data = JSON.parse(text) as T;
  } catch {
    data = text as unknown as T;
  }
  return { status: res.status, data };
}

async function runBatched<T>(items: T[], batchSize: number, fn: (item: T, idx: number) => Promise<void>) {
  for (let i = 0; i < items.length; i += batchSize) {
    const slice = items.slice(i, i + batchSize);
    await Promise.all(slice.map((item, j) => fn(item, i + j)));
  }
}

async function main() {
  const startedAt = Date.now();
  const endAt = startedAt + DURATION_SECONDS * 1000;

  console.log('=== Tomato Live Simulation Starting ===');
  console.log({
    API_URL,
    NUM_RIDERS,
    NUM_RESTAURANTS,
    NUM_CUSTOMERS,
    NUM_ORDERS,
    RIDER_CAPACITY,
    DURATION_SECONDS,
    PING_INTERVAL_MS,
    EXPIRE_PROBABILITY,
  });

  // 1. Verify API health
  const health = await apiJson<{ status: string }>('/health');
  if (health.status !== 200) {
    throw new Error(`API health check failed (${health.status}): ${JSON.stringify(health.data)}`);
  }

  // 2. Create real actors via POST /api/eval/actors
  const actorsRes = await apiJson<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  }>('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: NUM_CUSTOMERS,
      near: { lat: NEAR_LAT, lng: NEAR_LNG },
      rider_capacity: RIDER_CAPACITY,
    },
  });

  if (actorsRes.status !== 201) {
    throw new Error(`POST /api/eval/actors failed (${actorsRes.status}): ${JSON.stringify(actorsRes.data)}`);
  }

  const riders: RiderActor[] = actorsRes.data.riders.map((r, i) => {
    const angle = (i * 2 * Math.PI) / Math.max(NUM_RIDERS, 1);
    const radius = 0.002 + (i % 8) * 0.0012;
    return {
      ...r,
      lat: NEAR_LAT + Math.sin(angle) * radius,
      lng: NEAR_LNG + Math.cos(angle) * radius,
      dLat: Math.cos(angle) * 0.0004,
      dLng: -Math.sin(angle) * 0.0004,
    };
  });
  const riderMap = new Map(riders.map((r) => [r.id, r]));

  const restaurants: RestaurantActor[] = [];
  for (const r of actorsRes.data.restaurants) {
    const detail = await apiJson<{ restaurant: { menuItems: Array<{ id: string }> } }>(
      `/api/restaurants/${r.id}`,
    );
    const menuItemId = detail.data.restaurant.menuItems[0]?.id;
    if (!menuItemId) {
      throw new Error(`Restaurant ${r.id} has no available menu items`);
    }
    restaurants.push({ ...r, menuItemId });
  }

  const customers: CustomerActor[] = actorsRes.data.customers;

  // 3. Start realistic 5-second moving rider GPS ping loop
  let pingCount = 0;
  let stopLoops = false;
  const pingLoop = (async () => {
    while (!stopLoops && Date.now() < endAt) {
      await runBatched(riders, 25, async (rider) => {
        // Move realistically within ~1.5km box around center
        rider.lat += rider.dLat;
        rider.lng += rider.dLng;
        if (Math.abs(rider.lat - NEAR_LAT) > 0.015) rider.dLat = -rider.dLat;
        if (Math.abs(rider.lng - NEAR_LNG) > 0.015) rider.dLng = -rider.dLng;

        await apiJson(`/api/riders/${rider.id}/location`, {
          method: 'POST',
          token: rider.token,
          body: { lat: rider.lat, lng: rider.lng },
        });
        pingCount++;
      });
      if (Date.now() + PING_INTERVAL_MS >= endAt) break;
      await sleep(PING_INTERVAL_MS);
    }
  })();

  // 4. Create orders, sign & deliver payment webhooks, advance PLACED -> ACCEPTED -> READY in parallel
  const orders: OrderState[] = [];
  const orderIndices = Array.from({ length: NUM_ORDERS }, (_, i) => i);

  await runBatched(orderIndices, 20, async (i) => {
    const cust = customers[i % customers.length];
    const rest = restaurants[i % restaurants.length];

    const orderRes = await apiJson<{ id: string; status: string; total: number }>('/api/orders', {
      method: 'POST',
      token: cust.token,
      headers: { 'Idempotency-Key': `sim-${startedAt}-${i}` },
      body: {
        restaurantId: rest.id,
        items: [{ menuItemId: rest.menuItemId, quantity: 1 }],
        deliveryAddress: `Sim Destination ${i}`,
        deliveryLat: NEAR_LAT + ((i % 10) - 5) * 0.002,
        deliveryLng: NEAR_LNG + ((Math.floor(i / 10) % 10) - 5) * 0.002,
      },
    });
    if (orderRes.status !== 201) {
      throw new Error(`Order ${i} create failed (${orderRes.status}): ${JSON.stringify(orderRes.data)}`);
    }

    const orderId = orderRes.data.id;
    const total = orderRes.data.total;
    const state: OrderState = { id: orderId, total, restToken: rest.token };
    orders.push(state);

    const webhookBody = JSON.stringify({
      id: `sim_evt_${startedAt}_${i}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: total },
    });
    const payRes = await apiJson('/api/payments/webhook', {
      method: 'POST',
      body: webhookBody,
      headers: { 'X-Signature': signWebhook(webhookBody) },
    });
    if (payRes.status !== 200) {
      throw new Error(`Webhook ${i} failed (${payRes.status}): ${JSON.stringify(payRes.data)}`);
    }

    await apiJson(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: rest.token,
      body: { status: 'ACCEPTED' },
    });

    state.readyAtMs = Date.now();
    await apiJson(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: rest.token,
      body: { status: 'READY' },
    });
  });

  const orderMap = new Map(orders.map((o) => [o.id, o]));
  const intentionallyIgnoredOffers = new Set<string>();
  let totalAcceptSuccess = 0;
  let totalAcceptConflicts = 0;

  // 5. Rider offer polling, acceptance/expiration, and pickup -> delivery progression loop
  while (Date.now() < endAt) {
    // Poll GET /api/riders/:id/offers and decide accept vs intentionally ignore (expire)
    await runBatched(riders, 25, async (rider) => {
      const offersRes = await apiJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
        `/api/riders/${rider.id}/offers`,
        { token: rider.token },
      );
      if (offersRes.status !== 200 || !Array.isArray(offersRes.data.offers)) return;

      for (const offer of offersRes.data.offers) {
        if (intentionallyIgnoredOffers.has(offer.offer_id)) continue;

        // Deterministic-rate ignore so worker TTL expiration + re-dispatch are exercised
        if (Math.random() < EXPIRE_PROBABILITY) {
          intentionallyIgnoredOffers.add(offer.offer_id);
          continue;
        }

        const acceptRes = await apiJson<{ assignmentId?: string }>(
          `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
          { method: 'POST', token: rider.token },
        );
        if (acceptRes.status === 200) {
          totalAcceptSuccess++;
          const st = orderMap.get(offer.order_id);
          if (st) {
            st.assignedRiderId = rider.id;
            st.assignedRiderToken = rider.token;
            st.assignedAtMs = Date.now();
          }
        } else if (acceptRes.status === 409) {
          totalAcceptConflicts++;
        }
      }
    });

    // Advance assigned orders: READY -> PICKED_UP -> DELIVERED to free rider slots realistically
    const activeOrders = orders.filter((o) => o.assignedRiderToken && !o.delivered);
    await runBatched(activeOrders, 25, async (order) => {
      if (!order.pickedUpAt) {
        const res = await apiJson(`/api/orders/${order.id}/status`, {
          method: 'POST',
          token: order.assignedRiderToken,
          body: { status: 'PICKED_UP' },
        });
        if (res.status === 200) {
          order.pickedUpAt = Date.now();
        }
      } else if (Date.now() - order.pickedUpAt >= 2000) {
        const res = await apiJson(`/api/orders/${order.id}/status`, {
          method: 'POST',
          token: order.assignedRiderToken,
          body: { status: 'DELIVERED' },
        });
        if (res.status === 200) {
          order.delivered = true;
        }
      }
    });

    const deliveredCount = orders.filter((o) => o.delivered).length;
    if (deliveredCount === NUM_ORDERS) {
      break;
    }

    await sleep(500);
  }

  stopLoops = true;
  await pingLoop;

  // 6. Query PostgreSQL directly for exact ground-truth metrics and invariants
  const orderIds = orders.map((o) => o.id);
  const riderIds = Array.from(riderMap.keys());

  const [
    ordersInDb,
    deliveredInDb,
    assignedRows,
    duplicateAssignments,
    duplicateAcceptedOffers,
    capacityViolations,
    expiredOffersInDb,
    latencyRows,
  ] = await Promise.all([
    prisma.order.count({ where: { id: { in: orderIds } } }),
    prisma.order.count({ where: { id: { in: orderIds }, status: 'DELIVERED' } }),
    prisma.deliveryAssignment.findMany({
      where: { orderId: { in: orderIds } },
      select: { orderId: true },
      distinct: ['orderId'],
    }),
    prisma.$queryRaw<Array<{ order_id: string; cnt: bigint }>>`
      SELECT order_id, COUNT(*)::bigint AS cnt
      FROM delivery_assignments
      WHERE status = 'ACTIVE' AND order_id = ANY(${orderIds}::text[])
      GROUP BY order_id
      HAVING COUNT(*) > 1
    `,
    prisma.$queryRaw<Array<{ order_id: string; cnt: bigint }>>`
      SELECT order_id, COUNT(*)::bigint AS cnt
      FROM delivery_offers
      WHERE status = 'ACCEPTED' AND order_id = ANY(${orderIds}::text[])
      GROUP BY order_id
      HAVING COUNT(*) > 1
    `,
    prisma.$queryRaw<Array<{ rider_id: string; active_cnt: bigint; capacity: number }>>`
      SELECT r.id AS rider_id, COUNT(da.id)::bigint AS active_cnt, r.capacity
      FROM riders r
      JOIN delivery_assignments da ON da.rider_id = r.id AND da.status = 'ACTIVE'
      WHERE r.id = ANY(${riderIds}::text[])
      GROUP BY r.id, r.capacity
      HAVING COUNT(da.id) > r.capacity
    `,
    prisma.deliveryOffer.count({
      where: { orderId: { in: orderIds }, status: 'EXPIRED' },
    }),
    prisma.$queryRaw<Array<{ latency_ms: number }>>`
      SELECT EXTRACT(EPOCH FROM (da.assigned_at - o.ready_at)) * 1000 AS latency_ms
      FROM delivery_assignments da
      JOIN orders o ON o.id = da.order_id
      WHERE o.id = ANY(${orderIds}::text[]) AND o.ready_at IS NOT NULL
      ORDER BY latency_ms ASC
    `,
  ]);

  const latenciesMs = latencyRows
    .map((r) => Number(r.latency_ms))
    .filter((v) => Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);

  const avgLatencyMs =
    latenciesMs.length > 0
      ? Number((latenciesMs.reduce((a, b) => a + b, 0) / latenciesMs.length).toFixed(1))
      : 0;
  const p50LatencyMs = Number(percentile(latenciesMs, 50).toFixed(1));
  const p95LatencyMs = Number(percentile(latenciesMs, 95).toFixed(1));

  const assignedCount = assignedRows.length;
  const unassignedCount = ordersInDb - assignedCount;

  const report = {
    elapsedSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
    riders: NUM_RIDERS,
    riderCapacity: RIDER_CAPACITY,
    locationPingsSent: pingCount,
    ordersCreated: ordersInDb,
    ordersAssigned: assignedCount,
    ordersUnassigned: unassignedCount,
    duplicateActiveAssignments: duplicateAssignments.length,
    duplicateAcceptedOffers: duplicateAcceptedOffers.length,
    riderCapacityViolations: capacityViolations.length,
    averageDispatchLatencyMs: avgLatencyMs,
    p50DispatchLatencyMs: p50LatencyMs,
    p95DispatchLatencyMs: p95LatencyMs,
    expiredOffers: expiredOffersInDb,
    successfulDeliveries: deliveredInDb,
    acceptSuccessResponses: totalAcceptSuccess,
    acceptConflictResponses: totalAcceptConflicts,
  };

  console.log('\n=== TOMATO LIVE SIMULATION REPORT ===');
  console.log(JSON.stringify(report, null, 2));

  if (
    duplicateAssignments.length > 0 ||
    duplicateAcceptedOffers.length > 0 ||
    capacityViolations.length > 0
  ) {
    throw new Error('Concurrency invariant violated during simulation!');
  }
}

main()
  .catch((err) => {
    console.error('Simulation failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
