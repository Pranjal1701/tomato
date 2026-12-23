import { Prisma } from '@prisma/client';
import request from 'supertest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/config/prisma';
import { signToken } from '../../src/middleware/auth';
import { ordersRepository } from '../../src/modules/orders/orders.repository';
import { computeWebhookSignature } from '../../src/modules/payments/webhookSignature';

jest.mock('../../src/config/prisma', () => ({
  prisma: {
    $transaction: jest.fn(),
  },
}));

jest.mock('../../src/modules/orders/orders.repository', () => ({
  ordersRepository: {
    findIdempotencyRecord: jest.fn(),
    findOrderByIdWithDetails: jest.fn(),
  },
}));

jest.mock('../../src/modules/dispatch/dispatch.queue', () => ({
  enqueueOrderDispatch: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/modules/tracking/tracking.events', () => ({
  publishTrackingEvent: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/modules/riders/riders.location.service', () => ({
  riderLocationService: {
    getLatestLocation: jest.fn().mockResolvedValue(null),
    removeActiveOrderForRider: jest.fn().mockResolvedValue(undefined),
  },
}));

const mockedPrisma = prisma as unknown as { $transaction: jest.Mock };
const mockedOrdersRepo = ordersRepository as jest.Mocked<typeof ordersRepository>;

describe('Orders & Payments HTTP Routes (Supertest)', () => {
  const app = createApp();
  const secret = 'whsec_aiopen_r2_test';
  const restId = '11111111-1111-4111-8111-111111111111';
  const itemId = '22222222-2222-4222-8222-222222222222';
  const orderId = '33333333-3333-4333-8333-333333333333';

  const customerToken = signToken({
    userId: 'u-c1',
    role: 'CUSTOMER',
    email: 'alice@tomato.dev',
    customerId: 'cust-1',
  });

  const restaurantToken = signToken({
    userId: 'u-r1',
    role: 'RESTAURANT',
    email: 'chef@tomato.dev',
    restaurantId: restId,
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('POST /api/orders requires Idempotency-Key header and CUSTOMER role', async () => {
    const noKey = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ restaurantId: restId, items: [{ menuItemId: itemId, quantity: 1 }] });

    expect(noKey.status).toBe(400);
    expect(noKey.body.error.code).toBe('MISSING_IDEMPOTENCY_KEY');

    const wrongRole = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${restaurantToken}`)
      .set('Idempotency-Key', 'k1')
      .send({ restaurantId: restId, items: [{ menuItemId: itemId, quantity: 1 }] });

    expect(wrongRole.status).toBe(403);
  });

  test('POST /api/orders returns 409 when Idempotency-Key is reused with a different payload', async () => {
    mockedOrdersRepo.findIdempotencyRecord.mockResolvedValue({
      id: 'idem-1',
      customerId: 'cust-1',
      key: 'reused-key',
      requestHash: 'old-hash',
      orderId,
      statusCode: 201,
      responseBody: { id: orderId, status: 'PLACED', total: 100 },
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 3600_000),
    });

    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'reused-key')
      .send({ restaurantId: restId, items: [{ menuItemId: itemId, quantity: 3 }] });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
  });

  test('POST /api/orders/:id/status rejects illegal transition and unpaid acceptance with 409', async () => {
    mockedPrisma.$transaction.mockImplementationOnce(async (fn) =>
      fn({
        $queryRaw: jest.fn().mockResolvedValue([
          {
            id: orderId,
            status: 'PLACED',
            payment_status: 'PENDING',
            customer_id: 'cust-1',
            restaurant_id: restId,
            assigned_rider_id: null,
            delivery_lat: 28.63,
            delivery_lng: 77.21,
            version: 1,
          },
        ]),
      }),
    );

    const unpaid = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(unpaid.status).toBe(409);
    expect(unpaid.body.error.code).toBe('PAYMENT_REQUIRED');

    mockedPrisma.$transaction.mockImplementationOnce(async (fn) =>
      fn({
        $queryRaw: jest.fn().mockResolvedValue([
          {
            id: orderId,
            status: 'PLACED',
            payment_status: 'SUCCEEDED',
            customer_id: 'cust-1',
            restaurant_id: restId,
            assigned_rider_id: null,
            delivery_lat: 28.63,
            delivery_lng: 77.21,
            version: 1,
          },
        ]),
      }),
    );

    const illegal = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'DELIVERED' });
    expect(illegal.status).toBe(409);
    expect(illegal.body.error.code).toBe('ILLEGAL_STATE_TRANSITION');
  });

  test('POST /api/payments/webhook verifies raw-body HMAC, rejects forged/tampered/stale/replayed/mismatch, accepts valid', async () => {
    const bodyObj = {
      id: 'evt_http_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 100 },
    };
    const rawBody = JSON.stringify(bodyObj);
    const now = Math.floor(Date.now() / 1000);
    const validSig = computeWebhookSignature(now, rawBody, secret);

    // 1. Forged signature -> 401
    const forged = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${now},v1=${computeWebhookSignature(now, rawBody, 'wrong')}`)
      .send(rawBody);
    expect(forged.status).toBe(401);
    expect(forged.body.error.code).toBe('INVALID_SIGNATURE');

    // 2. Tampered whitespace (same JSON, different raw bytes) -> 401
    const spacedBody = JSON.stringify(bodyObj, null, 2);
    const tampered = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${now},v1=${validSig}`)
      .send(spacedBody);
    expect(tampered.status).toBe(401);

    // 3. Stale timestamp -> 401
    const oldTs = now - 600;
    const stale = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${oldTs},v1=${computeWebhookSignature(oldTs, rawBody, secret)}`)
      .send(rawBody);
    expect(stale.status).toBe(401);
    expect(stale.body.error.code).toBe('STALE_WEBHOOK_TIMESTAMP');

    // 4. Amount mismatch -> 422
    mockedPrisma.$transaction.mockImplementationOnce(async (fn) =>
      fn({
        paymentWebhookEvent: {
          create: jest.fn().mockResolvedValue({ id: 'wh-1' }),
          update: jest.fn(),
        },
        $queryRaw: jest.fn().mockResolvedValue([
          { id: orderId, total: new Prisma.Decimal('250.00'), payment_status: 'PENDING', status: 'PLACED' },
        ]),
      }),
    );
    const mismatch = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${now},v1=${validSig}`)
      .send(rawBody);
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.error.code).toBe('PAYMENT_AMOUNT_MISMATCH');

    // 5. Replayed event -> 409
    mockedPrisma.$transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.22.0',
      }),
    );
    const replay = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${now},v1=${validSig}`)
      .send(rawBody);
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe('DUPLICATE_WEBHOOK_EVENT');

    // 6. Valid webhook -> 200
    mockedPrisma.$transaction.mockImplementationOnce(async (fn) =>
      fn({
        paymentWebhookEvent: {
          create: jest.fn().mockResolvedValue({ id: 'wh-2' }),
          update: jest.fn().mockResolvedValue({}),
        },
        $queryRaw: jest.fn().mockResolvedValue([
          { id: orderId, total: new Prisma.Decimal('100.00'), payment_status: 'PENDING', status: 'PLACED' },
        ]),
        payment: {
          findFirst: jest.fn().mockResolvedValue({ id: 'pay-1', currency: 'INR' }),
          update: jest.fn().mockResolvedValue({}),
          create: jest.fn(),
        },
        order: { update: jest.fn().mockResolvedValue({}) },
      }),
    );
    const ok = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${now},v1=${validSig}`)
      .send(rawBody);
    expect(ok.status).toBe(200);
    expect(ok.body.success).toBe(true);
    expect(ok.body.processed).toBe(true);
  });
});
