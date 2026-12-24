import crypto from 'crypto';
import request from 'supertest';
import { createApp } from '../../src/app';
import { prisma, disconnectPrisma } from '../../src/config/prisma';
import { disconnectRedis, redis } from '../../src/config/redis';
import { closeDispatchQueue } from '../../src/modules/dispatch/dispatch.queue';
import { dispatchService } from '../../src/modules/dispatch/dispatch.service';
import {
  riderActiveOrdersKey,
  riderMetaKey,
  RIDERS_LAST_SEEN_KEY,
} from '../../src/modules/riders/riders.location.service';
import { ordersService } from '../../src/modules/orders/orders.service';
import { buildSignedWebhook, resetDatabaseAndRedis, sleep } from './helpers';

describe('Hostile Production-Readiness Audit (Live PostgreSQL + Redis)', () => {
  const app = createApp();

  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    await resetDatabaseAndRedis();
  });

  afterAll(async () => {
    await closeDispatchQueue();
    await disconnectRedis();
    await disconnectPrisma();
  });

  test('AUDIT 4: forged signature with invalid JSON body returns 401 (never 400); 10 concurrent identical webhooks process exactly once', async () => {
    // Forged signature + invalid schema body MUST return 401
    const forgedInvalid = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${Math.floor(Date.now() / 1000)},v1=deadbeef`)
      .send('{"unexpected":true}');
    expect(forgedInvalid.status).toBe(401);
    expect(forgedInvalid.body.error.code).toBe('INVALID_SIGNATURE');

    // Create real order
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: 2,
    });
    const cust = actors.body.customers[0];
    const rest = actors.body.restaurants[0];
    const restDetail = await request(app).get(`/api/restaurants/${rest.id}`);
    const menuItemId = restDetail.body.restaurant.menuItems[0].id as string;

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', `audit4-${crypto.randomUUID()}`)
      .send({ restaurantId: rest.id, items: [{ menuItemId, quantity: 1 }] });
    expect(orderRes.status).toBe(201);
    const orderId = orderRes.body.id as string;

    // Fire 10 simultaneous identical signed webhooks
    const webhook = buildSignedWebhook({
      id: `evt_concurrent_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: orderRes.body.total },
    });

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', webhook.signatureHeader)
          .send(webhook.rawBody),
      ),
    );

    const oks = responses.filter((r) => r.status === 200);
    const conflicts = responses.filter((r) => r.status === 409);
    expect(oks).toHaveLength(1);
    expect(conflicts).toHaveLength(9);

    const succeededPayments = await prisma.payment.count({
      where: { orderId, status: 'SUCCEEDED' },
    });
    expect(succeededPayments).toBe(1);
  });

  test('AUDIT 5: 10 concurrent POST /api/orders with identical Idempotency-Key create exactly 1 order', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: 2,
    });
    const cust = actors.body.customers[0];
    const rest = actors.body.restaurants[0];
    const restDetail = await request(app).get(`/api/restaurants/${rest.id}`);
    const menuItemId = restDetail.body.restaurant.menuItems[0].id as string;

    const idemKey = `audit5-${crypto.randomUUID()}`;
    const payload = {
      restaurantId: rest.id,
      items: [{ menuItemId, quantity: 2 }],
    };

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${cust.token}`)
          .set('Idempotency-Key', idemKey)
          .send(payload),
      ),
    );

    const uniqueOrderIds = new Set(responses.map((r) => r.body.id));
    expect(responses.every((r) => r.status === 201)).toBe(true);
    expect(uniqueOrderIds.size).toBe(1);

    const orderCount = await prisma.order.count({ where: { customerId: cust.id } });
    expect(orderCount).toBe(1);
  });

  test('AUDIT 6 & 7: stale riders cannot receive offers; recovery sweep expires overdue offers and re-dispatches stuck READY orders', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: 1,
    });
    const [riderStale, riderLive] = actors.body.riders;
    const rest = actors.body.restaurants[0];
    const cust = actors.body.customers[0];

    // Ping both riders, then age riderStale past 60s
    await request(app)
      .post(`/api/riders/${riderStale.id}/location`)
      .set('Authorization', `Bearer ${riderStale.token}`)
      .send({ lat: 28.6139, lng: 77.209 });
    await request(app)
      .post(`/api/riders/${riderLive.id}/location`)
      .set('Authorization', `Bearer ${riderLive.token}`)
      .send({ lat: 28.625, lng: 77.22 });

    const staleMs = Date.now() - 90_000;
    await redis.zadd(RIDERS_LAST_SEEN_KEY, staleMs, riderStale.id);
    await redis.hset(riderMetaKey(riderStale.id), { lastSeenAtMs: String(staleMs) });

    // Create a READY order simulating a lost queue job
    const order = await prisma.order.create({
      data: {
        customerId: cust.id,
        restaurantId: rest.id,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        dispatchStatus: 'QUEUED',
        subtotal: 100,
        deliveryFee: 0,
        total: 100,
        deliveryAddress: 'Recovery Dest',
        deliveryLat: 28.63,
        deliveryLng: 77.22,
        readyAt: new Date(),
      },
    });

    // Insert an overdue offer on riderStale (simulating worker crash before expiry job ran)
    await prisma.deliveryOffer.create({
      data: {
        orderId: order.id,
        riderId: riderStale.id,
        status: 'PENDING',
        distanceKm: 0.1,
        expiresAt: new Date(Date.now() - 10_000),
      },
    });

    const sweep = await dispatchService.runRecoverySweep();
    expect(sweep.expiredOffers).toBe(1);

    // Next dispatch must skip riderStale and offer only to riderLive
    const dispatched = await dispatchService.dispatchOrder(order.id, 2);
    expect(dispatched.outcome).toBe('OFFER_CREATED');
    expect(dispatched.riderId).toBe(riderLive.id);
  });

  test('AUDIT 8 & 9: enforces authorization, blocks rider impersonation, and matches exact eval/offer JSON shapes', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 2,
      restaurants: 2,
      customers: 2,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: 2,
    });
    expect(actors.status).toBe(201);
    expect(Object.keys(actors.body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(Object.keys(actors.body.riders[0]).sort()).toEqual(['capacity', 'id', 'token']);
    expect(Object.keys(actors.body.restaurants[0]).sort()).toEqual(['id', 'token']);
    expect(Object.keys(actors.body.customers[0]).sort()).toEqual(['id', 'token']);

    const [cust1, cust2] = actors.body.customers;
    const [rest1, rest2] = actors.body.restaurants;
    const [rider1, rider2] = actors.body.riders;

    // Rider impersonation blocked on /location and /offers
    expect(
      (
        await request(app)
          .post(`/api/riders/${rider1.id}/location`)
          .set('Authorization', `Bearer ${rider2.token}`)
          .send({ lat: 28.61, lng: 77.2 })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/riders/${rider1.id}/offers`)
          .set('Authorization', `Bearer ${rider2.token}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/riders/${rider1.id}/offers`)
          .set('Authorization', `Bearer ${cust1.token}`)
      ).status,
    ).toBe(403);

    // Exact offers response shape
    const offersRes = await request(app)
      .get(`/api/riders/${rider1.id}/offers`)
      .set('Authorization', `Bearer ${rider1.token}`);
    expect(offersRes.status).toBe(200);
    expect(offersRes.body).toEqual({ offers: [] });

    // Cross-customer & cross-restaurant access blocked
    const restDetail = await request(app).get(`/api/restaurants/${rest1.id}`);
    const menuItemId = restDetail.body.restaurant.menuItems[0].id as string;
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust1.token}`)
      .set('Idempotency-Key', `audit8-${crypto.randomUUID()}`)
      .send({ restaurantId: rest1.id, items: [{ menuItemId, quantity: 1 }] });
    const orderId = orderRes.body.id as string;

    expect(
      (
        await request(app)
          .get(`/api/orders/${orderId}`)
          .set('Authorization', `Bearer ${cust2.token}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/orders/${orderId}/status`)
          .set('Authorization', `Bearer ${rest2.token}`)
          .send({ status: 'ACCEPTED' })
      ).status,
    ).toBe(403);
  });

  test('AUDIT 10 (Load-balancing regression): 3 concurrent READY orders distribute across 3 distinct riders (no offer flooding)', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 3,
      restaurants: 1,
      customers: 3,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: 1,
    });
    const restId = actors.body.restaurants[0].id as string;
    const customers = actors.body.customers as Array<{ id: string }>;

    const orders = await Promise.all(
      customers.map((c) =>
        prisma.order.create({
          data: {
            customerId: c.id,
            restaurantId: restId,
            status: 'READY',
            paymentStatus: 'SUCCEEDED',
            dispatchStatus: 'QUEUED',
            subtotal: 100,
            deliveryFee: 0,
            total: 100,
            deliveryAddress: 'LB Dest',
            deliveryLat: 28.62,
            deliveryLng: 77.21,
            readyAt: new Date(),
          },
        }),
      ),
    );

    const dispatchResults = await Promise.all(
      orders.map((o) => dispatchService.dispatchOrder(o.id, 1)),
    );

    const offeredRiders = dispatchResults
      .filter((r) => r.outcome === 'OFFER_CREATED')
      .map((r) => r.riderId);

    // Every single one of the 3 idle riders should get 1 offer (zero flooding!)
    expect(offeredRiders).toHaveLength(3);
    expect(new Set(offeredRiders).size).toBe(3);
  });

  test('Redis active-order cache recovery restores missing entries, prunes stale entries, and resumes SSE location updates', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: 2,
    });
    const rider = actors.body.riders[0];
    const rest = actors.body.restaurants[0];
    const cust = actors.body.customers[0];

    const order = await prisma.order.create({
      data: {
        customerId: cust.id,
        restaurantId: rest.id,
        assignedRiderId: rider.id,
        status: 'PICKED_UP',
        paymentStatus: 'SUCCEEDED',
        dispatchStatus: 'ASSIGNED',
        subtotal: 100,
        deliveryFee: 0,
        total: 100,
        deliveryAddress: 'Recovery SSE Dest',
        deliveryLat: 28.65,
        deliveryLng: 77.209,
      },
    });
    await prisma.deliveryAssignment.create({
      data: {
        orderId: order.id,
        riderId: rider.id,
        status: 'ACTIVE',
      },
    });

    // Simulate crash/Redis flush losing active-order cache entry + injecting a stale orphan ID
    const cacheKey = riderActiveOrdersKey(rider.id);
    await redis.del(cacheKey);
    await redis.sadd(cacheKey, 'stale-completed-order-id');

    // Run reconciliation
    const sync = await dispatchService.reconcileActiveOrderCache();
    expect(sync.restored).toBe(1);
    expect(sync.removed).toBe(1);

    const members = await redis.smembers(cacheKey);
    expect(members).toEqual([order.id]);

    // Verify SSE location updates resume immediately after recovery
    const { createRedisSubscriber } = await import('../../src/config/redis');
    const { getOrderTrackingChannel } = await import('../../src/modules/tracking/tracking.events');
    const sub = createRedisSubscriber('recovery-test');
    await sub.connect();
    await sub.subscribe(getOrderTrackingChannel(order.id));

    const received: string[] = [];
    sub.on('message', (_ch, msg) => received.push(msg));
    await sleep(100);

    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 28.63, lng: 77.209 });

    await sleep(200);
    await sub.unsubscribe(getOrderTrackingChannel(order.id));
    await sub.quit();

    expect(received.length).toBeGreaterThanOrEqual(1);
    const parsed = JSON.parse(received[0]);
    expect(parsed.eventType).toBe('rider.location_updated');
    expect(parsed.orderId).toBe(order.id);
  });

  test('IdempotencyRecord cleanup deletes only expired records and preserves active records', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 0,
      restaurants: 0,
      customers: 1,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: 2,
    });
    const cust = actors.body.customers[0];

    await prisma.idempotencyRecord.createMany({
      data: [
        {
          customerId: cust.id,
          key: 'expired-key-1',
          requestHash: 'h1',
          statusCode: 201,
          responseBody: { id: 'o1' },
          expiresAt: new Date(Date.now() - 3600_000),
        },
        {
          customerId: cust.id,
          key: 'active-key-1',
          requestHash: 'h2',
          statusCode: 201,
          responseBody: { id: 'o2' },
          expiresAt: new Date(Date.now() + 3600_000),
        },
      ],
    });

    const deleted = await ordersService.cleanupExpiredIdempotencyRecords(new Date(), 100);
    expect(deleted).toBe(1);

    const remaining = await prisma.idempotencyRecord.findMany({
      where: { customerId: cust.id },
      select: { key: true },
    });
    expect(remaining).toEqual([{ key: 'active-key-1' }]);
  });

  test('BONUS: batches a matching-corridor second order onto a rider with spare capacity and exposes live surge status', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 2,
      restaurants: 1,
      customers: 3,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: 2,
    });
    const [riderA, riderB] = actors.body.riders;
    const rest = actors.body.restaurants[0];
    const [cust1, cust2, cust3] = actors.body.customers;

    // RiderA slightly farther than RiderB, both online near restaurant
    await request(app)
      .post(`/api/riders/${riderA.id}/location`)
      .set('Authorization', `Bearer ${riderA.token}`)
      .send({ lat: 28.616, lng: 77.211 });
    await request(app)
      .post(`/api/riders/${riderB.id}/location`)
      .set('Authorization', `Bearer ${riderB.token}`)
      .send({ lat: 28.614, lng: 77.209 });

    // RiderA already carries Order 1 heading to (28.63, 77.22)
    const order1 = await prisma.order.create({
      data: {
        customerId: cust1.id,
        restaurantId: rest.id,
        assignedRiderId: riderA.id,
        status: 'PICKED_UP',
        paymentStatus: 'SUCCEEDED',
        dispatchStatus: 'ASSIGNED',
        subtotal: 100,
        deliveryFee: 0,
        total: 100,
        deliveryAddress: 'Corridor Dest 1',
        deliveryLat: 28.63,
        deliveryLng: 77.22,
      },
    });
    await prisma.deliveryAssignment.create({
      data: { orderId: order1.id, riderId: riderA.id, status: 'ACTIVE' },
    });

    // Order 2 goes to nearly the same destination (should batch to RiderA!)
    const order2 = await prisma.order.create({
      data: {
        customerId: cust2.id,
        restaurantId: rest.id,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        dispatchStatus: 'QUEUED',
        subtotal: 100,
        deliveryFee: 0,
        total: 100,
        deliveryAddress: 'Corridor Dest 2',
        deliveryLat: 28.631,
        deliveryLng: 77.221,
        readyAt: new Date(),
      },
    });

    // Order 3 goes far away (should go to idle RiderB, not batched onto RiderA)
    const order3 = await prisma.order.create({
      data: {
        customerId: cust3.id,
        restaurantId: rest.id,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        dispatchStatus: 'QUEUED',
        subtotal: 100,
        deliveryFee: 0,
        total: 100,
        deliveryAddress: 'Opposite Side Dest',
        deliveryLat: 28.72,
        deliveryLng: 77.31,
        readyAt: new Date(),
      },
    });

    const offer2 = await dispatchService.dispatchOrder(order2.id, 1);
    expect(offer2.outcome).toBe('OFFER_CREATED');
    expect(offer2.riderId).toBe(riderA.id);

    const offer3 = await dispatchService.dispatchOrder(order3.id, 1);
    expect(offer3.outcome).toBe('OFFER_CREATED');
    expect(offer3.riderId).toBe(riderB.id);

    // Check live GET /api/dispatch/surge reflects 2 READY orders / 2 online riders (ratio = 1.0 -> NORMAL)
    const surgeNormal = await request(app).get('/api/dispatch/surge?lat=28.6139&lng=77.209');
    expect(surgeNormal.status).toBe(200);
    expect(surgeNormal.body.level).toBe('NORMAL');
    expect(surgeNormal.body.pendingReadyOrders).toBe(2);

    // Add 6 more unassigned READY orders -> 8 / 2 = 4.0 -> CRITICAL (2.0x multiplier)
    await prisma.order.createMany({
      data: Array.from({ length: 6 }, (_, i) => ({
        customerId: cust1.id,
        restaurantId: rest.id,
        status: 'READY' as const,
        paymentStatus: 'SUCCEEDED' as const,
        dispatchStatus: 'QUEUED' as const,
        subtotal: 100,
        deliveryFee: 0,
        total: 100,
        deliveryAddress: `Surge Order ${i}`,
        deliveryLat: 28.62,
        deliveryLng: 77.21,
        readyAt: new Date(),
      })),
    });

    const surgeCritical = await request(app).get('/api/dispatch/surge?lat=28.6139&lng=77.209');
    expect(surgeCritical.status).toBe(200);
    expect(surgeCritical.body.level).toBe('CRITICAL');
    expect(surgeCritical.body.surgeMultiplier).toBe(2);
    expect(surgeCritical.body.effectiveSearchRadiusKm).toBeGreaterThan(5);
  });
});
