import crypto from 'crypto';
import http from 'http';
import request from 'supertest';
import { createApp } from '../../src/app';
import { prisma, disconnectPrisma } from '../../src/config/prisma';
import { disconnectRedis, redis } from '../../src/config/redis';
import { closeDispatchQueue } from '../../src/modules/dispatch/dispatch.queue';
import { dispatchService } from '../../src/modules/dispatch/dispatch.service';
import {
  riderMetaKey,
  RIDERS_LAST_SEEN_KEY,
} from '../../src/modules/riders/riders.location.service';
import { startDispatchWorker } from '../../src/worker';
import { buildSignedWebhook, resetDatabaseAndRedis, sleep } from './helpers';

describe('Tomato API End-to-End Integration', () => {
  const app = createApp();
  let worker: ReturnType<typeof startDispatchWorker>;

  beforeAll(async () => {
    await prisma.$connect();
    await resetDatabaseAndRedis();
    worker = startDispatchWorker();
  });

  afterAll(async () => {
    await worker?.close();
    await closeDispatchQueue();
    await disconnectRedis();
    await disconnectPrisma();
  });

  test('covers auth, RBAC, idempotent orders, webhooks, state machine, dispatch, SSE, AI support, and eval actors', async () => {
    // 1. Register customer, restaurant, and two riders
    const custReg = await request(app).post('/api/auth/register').send({
      email: 'alice@tomato.test',
      password: 'Password123!',
      name: 'Alice',
      role: 'CUSTOMER',
      defaultAddress: 'Connaught Place',
      defaultLat: 28.63,
      defaultLng: 77.22,
    });
    expect(custReg.status).toBe(201);
    const customerToken = custReg.body.token as string;

    const restReg = await request(app).post('/api/auth/register').send({
      email: 'kitchen@tomato.test',
      password: 'Password123!',
      name: 'Tomato Kitchen',
      role: 'RESTAURANT',
      restaurantName: 'Tomato Kitchen',
      restaurantAddress: 'Central Delhi',
      lat: 28.6139,
      lng: 77.209,
      avgPrepMinutes: 15,
    });
    expect(restReg.status).toBe(201);
    const restaurantToken = restReg.body.token as string;
    const restaurantId = restReg.body.user.restaurantId as string;

    const itemRes = await request(app)
      .post(`/api/restaurants/${restaurantId}/items`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ name: 'Margherita Pizza', price: 250, isAvailable: true });
    expect(itemRes.status).toBe(201);
    const menuItemId = itemRes.body.item.id as string;

    const riderNearReg = await request(app).post('/api/auth/register').send({
      email: 'rider-near@tomato.test',
      password: 'Password123!',
      name: 'Rider Near',
      role: 'RIDER',
      capacity: 1,
    });
    const riderNearId = riderNearReg.body.user.riderId as string;
    const riderNearToken = riderNearReg.body.token as string;

    const riderFarReg = await request(app).post('/api/auth/register').send({
      email: 'rider-far@tomato.test',
      password: 'Password123!',
      name: 'Rider Far',
      role: 'RIDER',
      capacity: 1,
    });
    const riderFarId = riderFarReg.body.user.riderId as string;
    const riderFarToken = riderFarReg.body.token as string;

    // 2. RBAC: Customer must NOT update rider location
    const forbiddenLoc = await request(app)
      .post(`/api/riders/${riderNearId}/location`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ lat: 28.614, lng: 77.209 });
    expect(forbiddenLoc.status).toBe(403);

    // 3. Rider location updates (near vs far) + 60s offline check
    const nearLocRes = await request(app)
      .post(`/api/riders/${riderNearId}/location`)
      .set('Authorization', `Bearer ${riderNearToken}`)
      .send({ lat: 28.614, lng: 77.2091 });
    expect(nearLocRes.status).toBe(200);

    const farLocRes = await request(app)
      .post(`/api/riders/${riderFarId}/location`)
      .set('Authorization', `Bearer ${riderFarToken}`)
      .send({ lat: 28.635, lng: 77.23 });
    expect(farLocRes.status).toBe(200);

    // 4. Create order with Idempotency-Key (client supplies tampered total=1, server ignores)
    const idemKey = `order-key-${crypto.randomUUID()}`;
    const orderPayload = {
      restaurantId,
      items: [{ menuItemId, quantity: 2 }],
      deliveryAddress: 'Connaught Place',
      deliveryLat: 28.63,
      deliveryLng: 77.22,
      total: 1,
    };

    const orderRes1 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', idemKey)
      .send(orderPayload);
    expect(orderRes1.status).toBe(201);
    expect(orderRes1.body.total).toBe(500);
    expect(orderRes1.body.status).toBe('PLACED');
    const orderId = orderRes1.body.id as string;

    // 5. Repeat with same Idempotency-Key + same payload returns original order
    const orderRes2 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', idemKey)
      .send(orderPayload);
    expect(orderRes2.status).toBe(201);
    expect(orderRes2.body.id).toBe(orderId);
    expect(orderRes2.headers['x-idempotent-replay']).toBe('true');

    // 6. Reuse same Idempotency-Key with different payload -> 409
    const orderConflict = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', idemKey)
      .send({ ...orderPayload, items: [{ menuItemId, quantity: 3 }] });
    expect(orderConflict.status).toBe(409);

    // 7. Restaurant cannot accept before payment succeeds
    const unpaidAccept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(unpaidAccept.status).toBe(409);

    // 8. Payment webhook signature failures + valid payment + replay rejection
    const badSig = buildSignedWebhook(
      {
        id: 'evt_bad',
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: 500 },
      },
      { secret: 'wrong-secret' },
    );
    const badSigRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', badSig.signatureHeader)
      .send(badSig.rawBody);
    expect(badSigRes.status).toBe(401);

    const validPayment = buildSignedWebhook({
      id: 'evt_valid_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 500 },
    });
    const payRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', validPayment.signatureHeader)
      .send(validPayment.rawBody);
    expect(payRes.status).toBe(200);

    // Replay same event id -> 409
    const replayRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', validPayment.signatureHeader)
      .send(validPayment.rawBody);
    expect(replayRes.status).toBe(409);

    // 9. Illegal state transition PLACED -> READY rejected with 409
    const illegalReady = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });
    expect(illegalReady.status).toBe(409);

    // 10. Legal transitions PLACED -> ACCEPTED -> READY (enqueues async dispatch)
    const acceptRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(acceptRes.status).toBe(200);

    const readyRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });
    expect(readyRes.status).toBe(200);

    // Wait briefly for BullMQ worker to dispatch offer to NEAREST rider
    let offeredToNear: Array<{ offer_id: string; order_id: string }> = [];
    for (let i = 0; i < 30; i++) {
      const offersRes = await request(app)
        .get(`/api/riders/${riderNearId}/offers`)
        .set('Authorization', `Bearer ${riderNearToken}`);
      if (offersRes.body.offers?.length > 0) {
        offeredToNear = offersRes.body.offers;
        break;
      }
      await sleep(100);
    }
    expect(offeredToNear.length).toBe(1);
    expect(offeredToNear[0].order_id).toBe(orderId);
    const offerId = offeredToNear[0].offer_id;

    // Far rider should NOT have received the offer first
    const farOffersRes = await request(app)
      .get(`/api/riders/${riderFarId}/offers`)
      .set('Authorization', `Bearer ${riderFarToken}`);
    expect(farOffersRes.body.offers).toEqual([]);

    // Accept the offer
    const acceptOfferRes = await request(app)
      .post(`/api/riders/${riderNearId}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${riderNearToken}`);
    expect(acceptOfferRes.status).toBe(200);

    // 11. Verify SSE tracking stream emits initial snapshot
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as { port: number }).port;

    const sseBody = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: `/api/orders/${orderId}/track`,
          headers: { Authorization: `Bearer ${customerToken}` },
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => {
            data += chunk.toString();
            if (data.includes('"eventType":"snapshot"')) {
              req.destroy();
              resolve(data);
            }
          });
        },
      );
      req.on('error', (err) => {
        if (err.message.includes('socket hang up')) return;
        reject(err);
      });
      req.end();
    });
    server.close();
    expect(sseBody).toContain('event: tracking');
    expect(sseBody).toContain(orderId);

    // 12. AI support grounding returns real status & tool calls
    const supportRes = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ orderId, question: 'Where is my order?' });
    expect(supportRes.status).toBe(200);
    expect(supportRes.body.answer).toContain('READY');
    expect(supportRes.body.toolCalls.length).toBeGreaterThanOrEqual(5);

    // 13. Rider marks PICKED_UP -> DELIVERED
    const pickedRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riderNearToken}`)
      .send({ status: 'PICKED_UP' });
    expect(pickedRes.status).toBe(200);

    const deliveredRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riderNearToken}`)
      .send({ status: 'DELIVERED' });
    expect(deliveredRes.status).toBe(200);

    // 14. Verify 60s offline rider detection excludes stale riders from dispatch
    const staleMs = Date.now() - 65_000;
    await redis.zadd(RIDERS_LAST_SEEN_KEY, staleMs, riderNearId);
    await redis.hset(riderMetaKey(riderNearId), { lastSeenAtMs: String(staleMs) });

    // Create a second paid READY order — must skip stale near rider and offer to far rider
    const order2 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `order-key-${crypto.randomUUID()}`)
      .send(orderPayload);
    const order2Id = order2.body.id as string;
    const pay2 = buildSignedWebhook({
      id: 'evt_valid_2',
      type: 'payment.succeeded',
      data: { order_id: order2Id, amount: 500 },
    });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', pay2.signatureHeader)
      .send(pay2.rawBody);
    await request(app)
      .post(`/api/orders/${order2Id}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    await request(app)
      .post(`/api/orders/${order2Id}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });

    const dispatchRes = await dispatchService.dispatchOrder(order2Id, 1);
    if (dispatchRes.outcome === 'OFFER_CREATED') {
      expect(dispatchRes.riderId).toBe(riderFarId);
    } else {
      const farCheck = await prisma.deliveryOffer.findFirst({
        where: { orderId: order2Id, status: 'PENDING' },
      });
      expect(farCheck?.riderId).toBe(riderFarId);
    }

    // 15. Verify offer expiration rejects late accept
    const pendingOffer = await prisma.deliveryOffer.findFirst({
      where: { orderId: order2Id, status: 'PENDING' },
    });
    expect(pendingOffer).not.toBeNull();
    await prisma.deliveryOffer.update({
      where: { id: pendingOffer!.id },
      data: { expiresAt: new Date(Date.now() - 5000) },
    });
    const lateAccept = await request(app)
      .post(`/api/riders/${riderFarId}/offers/${pendingOffer!.id}/accept`)
      .set('Authorization', `Bearer ${riderFarToken}`);
    expect(lateAccept.status).toBe(409);

    // 16. Eval endpoint returns exact contract shape
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 3,
        restaurants: 2,
        customers: 3,
        near: { lat: 28.6139, lng: 77.209 },
        rider_capacity: 2,
      });
    expect(evalRes.status).toBe(201);
    expect(evalRes.body.riders).toHaveLength(3);
    expect(evalRes.body.riders[0]).toEqual(
      expect.objectContaining({
        id: expect.any(String),
        token: expect.any(String),
        capacity: 2,
      }),
    );
    expect(evalRes.body.restaurants).toHaveLength(2);
    expect(evalRes.body.customers).toHaveLength(3);
  });
});
