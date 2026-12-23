import { Prisma } from '@prisma/client';
import { prisma } from '../../src/config/prisma';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  UnprocessableEntityError,
} from '../../src/common/errors';
import { ordersRepository } from '../../src/modules/orders/orders.repository';
import { ordersService } from '../../src/modules/orders/orders.service';
import { paymentsService } from '../../src/modules/payments/payments.service';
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

const customerActor = {
  userId: 'user-cust-1',
  role: 'CUSTOMER' as const,
  email: 'alice@tomato.dev',
  customerId: 'cust-1',
};

const restaurantActor = {
  userId: 'user-rest-1',
  role: 'RESTAURANT' as const,
  email: 'chef@tomato.dev',
  restaurantId: 'rest-1',
};

describe('OrdersService', () => {
  const restId = '11111111-1111-4111-8111-111111111111';
  const itemId = '22222222-2222-4222-8222-222222222222';
  const orderId = '33333333-3333-4333-8333-333333333333';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('creates order and calculates total on the server ignoring tampered client total', async () => {
    mockedOrdersRepo.findIdempotencyRecord.mockResolvedValue(null);

    const orderCreate = jest.fn().mockImplementation(async ({ data }) => ({
      id: orderId,
      status: 'PLACED',
      subtotal: data.subtotal,
      deliveryFee: data.deliveryFee,
      total: data.total,
      paymentStatus: 'PENDING',
      restaurantId: restId,
      customerId: 'cust-1',
      deliveryAddress: data.deliveryAddress,
      deliveryLat: data.deliveryLat,
      deliveryLng: data.deliveryLng,
      createdAt: new Date('2026-12-21T10:00:00.000Z'),
      items: [
        {
          id: 'oi-1',
          menuItemId: itemId,
          name: 'Butter Chicken',
          unitPrice: new Prisma.Decimal('250.50'),
          quantity: 2,
          lineTotal: new Prisma.Decimal('501.00'),
        },
      ],
    }));

    const idempotencyCreate = jest.fn().mockResolvedValue({ id: 'idem-1' });

    mockedPrisma.$transaction.mockImplementation(async (fn) =>
      fn({
        customer: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'cust-1',
            defaultAddress: 'CP',
            defaultLat: 28.63,
            defaultLng: 77.21,
          }),
        },
        restaurant: {
          findUnique: jest.fn().mockResolvedValue({
            id: restId,
            isOpen: true,
            address: 'Janpath',
            lat: 28.61,
            lng: 77.2,
          }),
        },
        menuItem: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: itemId,
              restaurantId: restId,
              name: 'Butter Chicken',
              price: new Prisma.Decimal('250.50'),
              isAvailable: true,
            },
          ]),
        },
        order: { create: orderCreate },
        idempotencyRecord: { create: idempotencyCreate },
      }),
    );

    const res = await ordersService.createOrder(
      {
        restaurantId: restId,
        items: [{ menuItemId: itemId, quantity: 2 }],
        total: 1, // Tampered client total MUST be ignored
      },
      'idem-key-001',
      customerActor,
    );

    expect(res.replayed).toBe(false);
    expect(res.statusCode).toBe(201);
    expect(res.body.id).toBe(orderId);
    expect(res.body.status).toBe('PLACED');
    expect(res.body.total).toBe(501);
    expect(orderCreate).toHaveBeenCalledTimes(1);
    // Verifies initial OrderStatusHistory row is created transactionally
    expect(orderCreate.mock.calls[0][0].data.statusHistory.create.toStatus).toBe('PLACED');
    expect(idempotencyCreate).toHaveBeenCalledTimes(1);
  });

  test('replays original order for duplicate Idempotency-Key with identical payload', async () => {
    const savedBody = { id: orderId, status: 'PLACED', total: 501 };
    let savedHash = '';

    // Capture the exact hash produced by createOrder on first call
    mockedOrdersRepo.findIdempotencyRecord.mockResolvedValueOnce(null);
    mockedPrisma.$transaction.mockImplementationOnce(async (fn) =>
      fn({
        customer: { findUnique: jest.fn().mockResolvedValue({ id: 'cust-1', defaultAddress: 'CP', defaultLat: 28.63, defaultLng: 77.21 }) },
        restaurant: { findUnique: jest.fn().mockResolvedValue({ id: restId, isOpen: true, address: 'Janpath', lat: 28.61, lng: 77.2 }) },
        menuItem: { findMany: jest.fn().mockResolvedValue([{ id: itemId, restaurantId: restId, name: 'Butter Chicken', price: new Prisma.Decimal('250.50'), isAvailable: true }]) },
        order: {
          create: jest.fn().mockImplementation(async ({ data }) => ({
            id: orderId,
            status: 'PLACED',
            subtotal: data.subtotal,
            deliveryFee: data.deliveryFee,
            total: data.total,
            paymentStatus: 'PENDING',
            restaurantId: restId,
            customerId: 'cust-1',
            deliveryAddress: 'CP',
            deliveryLat: 28.63,
            deliveryLng: 77.21,
            createdAt: new Date('2026-12-21T10:00:00.000Z'),
            items: [],
          })),
        },
        idempotencyRecord: {
          create: jest.fn().mockImplementation(async ({ data }) => {
            savedHash = data.requestHash;
            return { id: 'idem-1' };
          }),
        },
      }),
    );

    const payload = {
      restaurantId: restId,
      items: [{ menuItemId: itemId, quantity: 2 }],
    };

    await ordersService.createOrder(payload, 'dup-key', customerActor);

    // Second request with same key and same payload replays original result
    mockedOrdersRepo.findIdempotencyRecord.mockResolvedValueOnce({
      id: 'idem-1',
      customerId: 'cust-1',
      key: 'dup-key',
      requestHash: savedHash,
      orderId,
      statusCode: 201,
      responseBody: savedBody,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 3600_000),
    });

    const replay = await ordersService.createOrder(payload, 'dup-key', customerActor);
    expect(replay.replayed).toBe(true);
    expect(replay.body).toEqual(savedBody);
    expect(mockedPrisma.$transaction).toHaveBeenCalledTimes(1);
  });

  test('rejects conflicting Idempotency-Key reuse with different payload (409)', async () => {
    mockedOrdersRepo.findIdempotencyRecord.mockResolvedValue({
      id: 'idem-1',
      customerId: 'cust-1',
      key: 'conflict-key',
      requestHash: 'different-sha256-hash',
      orderId,
      statusCode: 201,
      responseBody: { id: orderId, status: 'PLACED', total: 501 },
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 3600_000),
    });

    await expect(
      ordersService.createOrder(
        {
          restaurantId: restId,
          items: [{ menuItemId: itemId, quantity: 5 }],
        },
        'conflict-key',
        customerActor,
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });
  });

  test('enforces ownership on GET /api/orders/:id', async () => {
    mockedOrdersRepo.findOrderByIdWithDetails.mockResolvedValue({
      id: orderId,
      customerId: 'cust-1',
      restaurantId: 'rest-1',
      assignedRiderId: 'rider-1',
      status: 'ACCEPTED',
      paymentStatus: 'SUCCEEDED',
      dispatchStatus: 'IDLE',
      subtotal: new Prisma.Decimal('200'),
      deliveryFee: new Prisma.Decimal('0'),
      total: new Prisma.Decimal('200'),
      deliveryAddress: 'CP',
      deliveryLat: 28.63,
      deliveryLng: 77.21,
      placedAt: new Date(),
      acceptedAt: new Date(),
      readyAt: null,
      pickedUpAt: null,
      deliveredAt: null,
      cancelledAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      restaurant: { id: 'rest-1', name: 'Spice', address: 'Janpath', lat: 28.61, lng: 77.2, avgPrepMinutes: 15 },
      items: [],
      assignments: [],
      statusHistory: [],
    } as never);

    // Different customer -> 403
    await expect(
      ordersService.getOrderById(orderId, {
        ...customerActor,
        customerId: 'cust-other',
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // Different restaurant -> 403
    await expect(
      ordersService.getOrderById(orderId, {
        ...restaurantActor,
        restaurantId: 'rest-other',
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // Owning customer -> allowed
    const owned = await ordersService.getOrderById(orderId, customerActor);
    expect(owned.id).toBe(orderId);
    expect(owned.total).toBe(200);
  });

  test('prevents restaurant acceptance before payment succeeds (409 PAYMENT_REQUIRED)', async () => {
    mockedPrisma.$transaction.mockImplementation(async (fn) =>
      fn({
        $queryRaw: jest.fn().mockResolvedValue([
          {
            id: orderId,
            status: 'PLACED',
            payment_status: 'PENDING',
            customer_id: 'cust-1',
            restaurant_id: 'rest-1',
            assigned_rider_id: null,
            delivery_lat: 28.63,
            delivery_lng: 77.21,
            version: 1,
          },
        ]),
      }),
    );

    await expect(
      ordersService.updateOrderStatus(orderId, { status: 'ACCEPTED' }, restaurantActor),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PAYMENT_REQUIRED' });
  });

  test('rejects illegal state transition PLACED -> READY with 409', async () => {
    mockedPrisma.$transaction.mockImplementation(async (fn) =>
      fn({
        $queryRaw: jest.fn().mockResolvedValue([
          {
            id: orderId,
            status: 'PLACED',
            payment_status: 'SUCCEEDED',
            customer_id: 'cust-1',
            restaurant_id: 'rest-1',
            assigned_rider_id: null,
            delivery_lat: 28.63,
            delivery_lng: 77.21,
            version: 1,
          },
        ]),
      }),
    );

    await expect(
      ordersService.updateOrderStatus(orderId, { status: 'READY' }, restaurantActor),
    ).rejects.toMatchObject({ statusCode: 409, code: 'ILLEGAL_STATE_TRANSITION' });
  });

  test('records OrderStatusHistory on legal transition PLACED -> ACCEPTED', async () => {
    const historyCreate = jest.fn().mockResolvedValue({ id: 'h-1' });
    const orderUpdate = jest.fn().mockResolvedValue({
      id: orderId,
      status: 'ACCEPTED',
      paymentStatus: 'SUCCEEDED',
      dispatchStatus: 'IDLE',
      total: new Prisma.Decimal('200'),
      deliveryLat: 28.63,
      deliveryLng: 77.21,
      updatedAt: new Date('2026-12-21T10:05:00.000Z'),
    });

    mockedPrisma.$transaction.mockImplementation(async (fn) =>
      fn({
        $queryRaw: jest.fn().mockResolvedValue([
          {
            id: orderId,
            status: 'PLACED',
            payment_status: 'SUCCEEDED',
            customer_id: 'cust-1',
            restaurant_id: 'rest-1',
            assigned_rider_id: null,
            delivery_lat: 28.63,
            delivery_lng: 77.21,
            version: 1,
          },
        ]),
        order: { update: orderUpdate },
        orderStatusHistory: { create: historyCreate },
        restaurant: {
          findUnique: jest.fn().mockResolvedValue({ lat: 28.61, lng: 77.2, avgPrepMinutes: 15 }),
        },
      }),
    );

    const res = await ordersService.updateOrderStatus(
      orderId,
      { status: 'ACCEPTED', reason: 'Kitchen confirmed' },
      restaurantActor,
    );

    expect(res.status).toBe('ACCEPTED');
    expect(historyCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        orderId,
        fromStatus: 'PLACED',
        toStatus: 'ACCEPTED',
        changedByUserId: restaurantActor.userId,
        changedByRole: 'RESTAURANT',
        reason: 'Kitchen confirmed',
      }),
    });
  });
});

describe('PaymentsService', () => {
  const secret = 'whsec_aiopen_r2_test';
  const orderId = '33333333-3333-4333-8333-333333333333';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  function sign(payload: Record<string, unknown>, opts?: { secret?: string; timestamp?: number }) {
    const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
    const ts = opts?.timestamp ?? Math.floor(Date.now() / 1000);
    const sig = computeWebhookSignature(ts, rawBody, opts?.secret ?? secret);
    return { rawBody, signatureHeader: `t=${ts},v1=${sig}` };
  }

  test('processes valid signed payment.succeeded webhook transactionally and updates pending payment', async () => {
    const payload = {
      id: 'evt_ok_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 250.5 },
    };
    const { rawBody, signatureHeader } = sign(payload);

    const paymentUpdate = jest.fn().mockResolvedValue({});
    const orderUpdate = jest.fn().mockResolvedValue({});
    const webhookUpdate = jest.fn().mockResolvedValue({});

    mockedPrisma.$transaction.mockImplementation(async (fn) =>
      fn({
        paymentWebhookEvent: {
          create: jest.fn().mockResolvedValue({ id: 'wh-1' }),
          update: webhookUpdate,
        },
        $queryRaw: jest.fn().mockResolvedValue([
          { id: orderId, total: new Prisma.Decimal('250.50'), payment_status: 'PENDING', status: 'PLACED' },
        ]),
        payment: {
          findFirst: jest.fn().mockResolvedValue({ id: 'pay-1', currency: 'INR' }),
          update: paymentUpdate,
          create: jest.fn(),
        },
        order: { update: orderUpdate },
      }),
    );

    const res = await paymentsService.processWebhook({
      rawBody,
      signatureHeader,
      payload,
      secret,
      toleranceSeconds: 300,
    });

    expect(res.processed).toBe(true);
    expect(paymentUpdate).toHaveBeenCalledTimes(1);
    expect(orderUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: orderId },
        data: expect.objectContaining({ paymentStatus: 'SUCCEEDED' }),
      }),
    );
    expect(webhookUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ processed: true }),
      }),
    );
  });

  test('rejects forged signature before touching database (401)', async () => {
    const payload = {
      id: 'evt_forged',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 250.5 },
    };
    const { rawBody, signatureHeader } = sign(payload, { secret: 'attacker-secret' });

    await expect(
      paymentsService.processWebhook({
        rawBody,
        signatureHeader,
        payload,
        secret,
        toleranceSeconds: 300,
      }),
    ).rejects.toBeInstanceOf(UnauthorizedError);
    expect(mockedPrisma.$transaction).not.toHaveBeenCalled();
  });

  test('rejects replayed event ID via unique constraint (409 DUPLICATE_WEBHOOK_EVENT)', async () => {
    const payload = {
      id: 'evt_replay',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 250.5 },
    };
    const { rawBody, signatureHeader } = sign(payload);

    mockedPrisma.$transaction.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.22.0',
      }),
    );

    await expect(
      paymentsService.processWebhook({
        rawBody,
        signatureHeader,
        payload,
        secret,
        toleranceSeconds: 300,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'DUPLICATE_WEBHOOK_EVENT' });
  });

  test('rejects payment amount mismatch (422 PAYMENT_AMOUNT_MISMATCH)', async () => {
    const payload = {
      id: 'evt_mismatch',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 10 },
    };
    const { rawBody, signatureHeader } = sign(payload);

    mockedPrisma.$transaction.mockImplementation(async (fn) =>
      fn({
        paymentWebhookEvent: {
          create: jest.fn().mockResolvedValue({ id: 'wh-2' }),
          update: jest.fn(),
        },
        $queryRaw: jest.fn().mockResolvedValue([
          { id: orderId, total: new Prisma.Decimal('250.50'), payment_status: 'PENDING', status: 'PLACED' },
        ]),
      }),
    );

    await expect(
      paymentsService.processWebhook({
        rawBody,
        signatureHeader,
        payload,
        secret,
        toleranceSeconds: 300,
      }),
    ).rejects.toBeInstanceOf(UnprocessableEntityError);
  });

  test('rejects duplicate payment.succeeded on already-paid order (409 ORDER_ALREADY_PAID)', async () => {
    const payload = {
      id: 'evt_second_charge',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 250.5 },
    };
    const { rawBody, signatureHeader } = sign(payload);

    mockedPrisma.$transaction.mockImplementation(async (fn) =>
      fn({
        paymentWebhookEvent: {
          create: jest.fn().mockResolvedValue({ id: 'wh-3' }),
          update: jest.fn(),
        },
        $queryRaw: jest.fn().mockResolvedValue([
          { id: orderId, total: new Prisma.Decimal('250.50'), payment_status: 'SUCCEEDED', status: 'PLACED' },
        ]),
      }),
    );

    await expect(
      paymentsService.processWebhook({
        rawBody,
        signatureHeader,
        payload,
        secret,
        toleranceSeconds: 300,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  test('returns 404 when webhook references unknown order', async () => {
    const payload = {
      id: 'evt_missing_order',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 100 },
    };
    const { rawBody, signatureHeader } = sign(payload);

    mockedPrisma.$transaction.mockImplementation(async (fn) =>
      fn({
        paymentWebhookEvent: {
          create: jest.fn().mockResolvedValue({ id: 'wh-4' }),
          update: jest.fn(),
        },
        $queryRaw: jest.fn().mockResolvedValue([]),
      }),
    );

    await expect(
      paymentsService.processWebhook({
        rawBody,
        signatureHeader,
        payload,
        secret,
        toleranceSeconds: 300,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
