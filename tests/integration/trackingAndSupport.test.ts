import crypto from 'crypto';
import http from 'http';
import request from 'supertest';
import { createApp } from '../../src/app';
import { env } from '../../src/config/env';
import { prisma, disconnectPrisma } from '../../src/config/prisma';
import { disconnectRedis } from '../../src/config/redis';
import { signToken } from '../../src/middleware/auth';
import { closeDispatchQueue } from '../../src/modules/dispatch/dispatch.queue';
import { dispatchService } from '../../src/modules/dispatch/dispatch.service';
import { TrackingEventPayload } from '../../src/modules/tracking/tracking.events';
import { buildSignedWebhook, resetDatabaseAndRedis, sleep } from './helpers';

interface SseReceivedEvent {
  event: string;
  id?: string;
  data: TrackingEventPayload & { reconnectedFromEventId?: string | null };
}

function openSseStream(
  port: number,
  path: string,
  token: string,
  headers?: Record<string, string>,
): {
  events: SseReceivedEvent[];
  ready: Promise<void>;
  close: () => void;
} {
  const events: SseReceivedEvent[] = [];
  let reqRef: http.ClientRequest | null = null;
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;

  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  reqRef = http.request(
    {
      hostname: '127.0.0.1',
      port,
      path,
      headers: {
        Authorization: `Bearer ${token}`,
        ...headers,
      },
    },
    (res) => {
      if (res.statusCode !== 200) {
        rejectReady(new Error(`Expected SSE 200, got ${res.statusCode}`));
        return;
      }
      resolveReady();

      let buffer = '';
      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop() ?? '';

        for (const block of blocks) {
          const lines = block.split('\n');
          let event = 'message';
          let id: string | undefined;
          const dataLines: string[] = [];

          for (const line of lines) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('id:')) id = line.slice(3).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }

          if (dataLines.length > 0) {
            try {
              const parsed = JSON.parse(dataLines.join('\n')) as SseReceivedEvent['data'];
              events.push({ event, id, data: parsed });
            } catch {
              // ignore non-json comments
            }
          }
        }
      });
    },
  );

  reqRef.on('error', (err) => {
    if (err.message.includes('socket hang up') || err.message.includes('ECONNRESET')) {
      return;
    }
    rejectReady(err);
  });
  reqRef.end();

  return {
    events,
    ready,
    close: () => {
      reqRef?.destroy();
    },
  };
}

describe('Realtime SSE Tracking, AI Support Grounding & Health', () => {
  const app = createApp();
  let server: http.Server;
  let port: number;

  beforeAll(async () => {
    await prisma.$connect();
    await resetDatabaseAndRedis();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    port = (server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDispatchQueue();
    await disconnectRedis();
    await disconnectPrisma();
  });

  test('GET /health verifies PostgreSQL and Redis are healthy', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      service: 'tomato-api',
      checks: { database: 'ok', redis: 'ok' },
    });
  });

  test('SSE tracking streams snapshot, assignment, moving rider ETA updates, status changes, reconnect, heartbeat, and enforces auth', async () => {
    const evalRes = await request(app).post('/api/eval/actors').send({
      riders: 2,
      restaurants: 1,
      customers: 2,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: 2,
    });
    expect(evalRes.status).toBe(201);

    const [cust1, cust2] = evalRes.body.customers as Array<{ id: string; token: string }>;
    const rest = evalRes.body.restaurants[0] as { id: string; token: string };
    const [rider1, rider2] = evalRes.body.riders as Array<{ id: string; token: string }>;

    const restDetails = await request(app).get(`/api/restaurants/${rest.id}`);
    const menuItemId = restDetails.body.restaurant.menuItems[0].id as string;

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust1.token}`)
      .set('Idempotency-Key', `sse-${crypto.randomUUID()}`)
      .send({
        restaurantId: rest.id,
        items: [{ menuItemId, quantity: 1 }],
        deliveryAddress: 'Destination North',
        deliveryLat: 28.6639,
        deliveryLng: 77.209,
      });
    expect(orderRes.status).toBe(201);
    const orderId = orderRes.body.id as string;

    const payment = buildSignedWebhook({
      id: `evt_sse_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: orderRes.body.total },
    });
    expect(
      (
        await request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', payment.signatureHeader)
          .send(payment.rawBody)
      ).status,
    ).toBe(200);

    // Unauthorized access checks: unauthenticated (401), other customer (403), unassigned rider (403)
    expect((await request(app).get(`/api/orders/${orderId}/track`)).status).toBe(401);
    expect(
      (
        await request(app)
          .get(`/api/orders/${orderId}/track`)
          .set('Authorization', `Bearer ${cust2.token}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/orders/${orderId}/track`)
          .set('Authorization', `Bearer ${rider2.token}`)
      ).status,
    ).toBe(403);

    // Open SSE stream with fast heartbeat interval to verify heartbeat delivery
    const originalHeartbeat = env.SSE_HEARTBEAT_INTERVAL_MS;
    env.SSE_HEARTBEAT_INTERVAL_MS = 150;

    const stream = openSseStream(port, `/api/orders/${orderId}/track`, cust1.token);
    try {
      await stream.ready;
      await sleep(250);

      // Verify heartbeat fired
      expect(stream.events.some((e) => e.event === 'heartbeat')).toBe(true);

      // Transition PLACED -> ACCEPTED -> READY
      await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${rest.token}`)
        .send({ status: 'ACCEPTED' });
      await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${rest.token}`)
        .send({ status: 'READY' });

      // Position rider1 closest, dispatch & accept
      await request(app)
        .post(`/api/riders/${rider1.id}/location`)
        .set('Authorization', `Bearer ${rider1.token}`)
        .send({ lat: 28.6139, lng: 77.209 });
      await request(app)
        .post(`/api/riders/${rider2.id}/location`)
        .set('Authorization', `Bearer ${rider2.token}`)
        .send({ lat: 28.7, lng: 77.3 });

      const offer = await dispatchService.dispatchOrder(orderId, 1);
      expect(offer.outcome).toBe('OFFER_CREATED');
      const assignedToken = offer.riderId === rider1.id ? rider1.token : rider2.token;

      expect(
        (
          await request(app)
            .post(`/api/riders/${offer.riderId}/offers/${offer.offerId}/accept`)
            .set('Authorization', `Bearer ${assignedToken}`)
        ).status,
      ).toBe(200);

      await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${assignedToken}`)
        .send({ status: 'PICKED_UP' });

      // Rider moves far -> near destination (ETA must strictly decrease)
      await request(app)
        .post(`/api/riders/${offer.riderId}/location`)
        .set('Authorization', `Bearer ${assignedToken}`)
        .send({ lat: 28.615, lng: 77.209 });
      await sleep(100);
      await request(app)
        .post(`/api/riders/${offer.riderId}/location`)
        .set('Authorization', `Bearer ${assignedToken}`)
        .send({ lat: 28.659, lng: 77.209 });
      await sleep(250);
    } finally {
      env.SSE_HEARTBEAT_INTERVAL_MS = originalHeartbeat;
      stream.close();
    }

    const trackingEvents = stream.events.filter((e) => e.event === 'tracking');
    const eventTypes = trackingEvents.map((e) => e.data.eventType);
    expect(eventTypes).toContain('snapshot');
    expect(eventTypes).toContain('order.status_changed');
    expect(eventTypes).toContain('assignment.created');
    expect(eventTypes).toContain('rider.location_updated');

    const locationEvents = trackingEvents.filter((e) => e.data.eventType === 'rider.location_updated');
    expect(locationEvents.length).toBeGreaterThanOrEqual(2);
    expect(locationEvents[locationEvents.length - 1].data.etaMinutes!).toBeLessThan(
      locationEvents[0].data.etaMinutes!,
    );

    // Reconnect with Last-Event-ID returns fresh snapshot referencing it
    const lastId = trackingEvents[trackingEvents.length - 1].id ?? 'fallback-id';
    const reconnect = openSseStream(port, `/api/orders/${orderId}/track`, cust1.token, {
      'Last-Event-ID': lastId,
    });
    await reconnect.ready;
    await sleep(200);
    reconnect.close();

    const snap = reconnect.events.find((e) => e.data.eventType === 'snapshot');
    expect(snap).toBeDefined();
    expect(snap!.data.reconnectedFromEventId).toBe(lastId);

    // AI Support Grounding
    await prisma.order.update({
      where: { id: orderId },
      data: {
        acceptedAt: new Date(Date.now() - 40 * 60_000),
        readyAt: new Date(Date.now() - 5 * 60_000),
      },
    });

    const whereRes = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust1.token}`)
      .send({ orderId, question: 'Where is my order?' });
    expect(whereRes.status).toBe(200);
    expect(whereRes.body.answer).toContain('PICKED_UP');
    expect(whereRes.body.data.riderLocation.available).toBe(true);
    expect(whereRes.body.data.eta.etaMinutes).toBeGreaterThan(0);

    const lateRes = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust1.token}`)
      .send({ orderId, question: 'Why is my order late?' });
    expect(lateRes.status).toBe(200);
    expect(lateRes.body.delayClassification.category).toBe('RESTAURANT_PREP_DELAY');

    const leakCheck = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust2.token}`)
      .send({ orderId, question: 'Where is my order?' });
    expect(leakCheck.status).toBe(200);
    expect(leakCheck.body.answer.toLowerCase()).toContain('unavailable');
    expect(leakCheck.body.answer).not.toContain('PICKED_UP');
  });

  test('supports multiple simultaneous authorized subscribers and cleans up disconnected ones', async () => {
    const evalRes = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: 2,
    });
    const cust = evalRes.body.customers[0] as { id: string; token: string };
    const rest = evalRes.body.restaurants[0] as { id: string; token: string };
    const rider = evalRes.body.riders[0] as { id: string; token: string };

    const adminToken = signToken({
      userId: 'admin-sse-test',
      role: 'ADMIN',
      email: 'admin@tomato.dev',
    });

    const restDetails = await request(app).get(`/api/restaurants/${rest.id}`);
    const menuItemId = restDetails.body.restaurant.menuItems[0].id as string;

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', `sse-multi-${crypto.randomUUID()}`)
      .send({
        restaurantId: rest.id,
        items: [{ menuItemId, quantity: 1 }],
        deliveryAddress: 'Multi Sub Dest',
        deliveryLat: 28.65,
        deliveryLng: 77.209,
      });
    const orderId = orderRes.body.id as string;

    const pay = buildSignedWebhook({
      id: `evt_multi_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: orderRes.body.total },
    });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', pay.signatureHeader)
      .send(pay.rawBody);

    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'ACCEPTED' });
    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });

    const offer = await dispatchService.dispatchOrder(orderId, 1);
    expect(offer.outcome).toBe('OFFER_CREATED');
    await request(app)
      .post(`/api/riders/${rider.id}/offers/${offer.offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);

    // Connect 3 simultaneous subscribers: customer + assigned rider + admin
    const subCust = openSseStream(port, `/api/orders/${orderId}/track`, cust.token);
    const subRider = openSseStream(port, `/api/orders/${orderId}/track`, rider.token);
    const subAdmin = openSseStream(port, `/api/orders/${orderId}/track`, adminToken);
    await Promise.all([subCust.ready, subRider.ready, subAdmin.ready]);
    await sleep(200);

    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'PICKED_UP' });
    await sleep(200);

    expect(subCust.events.some((e) => e.data.orderStatus === 'PICKED_UP')).toBe(true);
    expect(subRider.events.some((e) => e.data.orderStatus === 'PICKED_UP')).toBe(true);
    expect(subAdmin.events.some((e) => e.data.orderStatus === 'PICKED_UP')).toBe(true);

    // Disconnect customer subscriber — rider & admin keep receiving location updates
    subCust.close();
    await sleep(150);

    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 28.64, lng: 77.209 });
    await sleep(200);

    expect(subRider.events.some((e) => e.data.eventType === 'rider.location_updated')).toBe(true);
    expect(subAdmin.events.some((e) => e.data.eventType === 'rider.location_updated')).toBe(true);

    subRider.close();
    subAdmin.close();
  });
});
