import { Prisma } from '@prisma/client';
import { prisma } from '../../src/config/prisma';
import { riderLocationService } from '../../src/modules/riders/riders.location.service';
import { classifyOrderDelay } from '../../src/modules/analytics/delayClassifier';
import { supportService } from '../../src/modules/support/support.service';

jest.mock('../../src/config/prisma', () => ({
  prisma: {
    order: {
      findUnique: jest.fn(),
    },
    orderStatusHistory: {
      findMany: jest.fn(),
    },
  },
}));

jest.mock('../../src/modules/riders/riders.location.service', () => ({
  riderLocationService: {
    getLatestLocation: jest.fn(),
  },
}));

const mockedPrisma = prisma as unknown as {
  order: { findUnique: jest.Mock };
  orderStatusHistory: { findMany: jest.Mock };
};
const mockedLoc = riderLocationService as jest.Mocked<typeof riderLocationService>;

describe('AI Support Service Grounding & Privacy Guarantees', () => {
  const orderId = '44444444-4444-4444-8444-444444444444';

  const sampleOrder = {
    id: orderId,
    customerId: 'cust-owner',
    restaurantId: 'rest-owner',
    assignedRiderId: 'rider-assigned',
    status: 'PICKED_UP',
    paymentStatus: 'SUCCEEDED',
    dispatchStatus: 'ASSIGNED',
    total: new Prisma.Decimal('320.00'),
    deliveryAddress: 'Connaught Place',
    deliveryLat: 28.65,
    deliveryLng: 77.209,
    placedAt: new Date(Date.now() - 30 * 60_000),
    acceptedAt: new Date(Date.now() - 28 * 60_000),
    readyAt: new Date(Date.now() - 12 * 60_000),
    pickedUpAt: new Date(Date.now() - 10 * 60_000),
    deliveredAt: null,
    updatedAt: new Date(),
    restaurant: {
      id: 'rest-owner',
      name: 'Spice Route Kitchen',
      lat: 28.6139,
      lng: 77.209,
      avgPrepMinutes: 15,
    },
    items: [
      { name: 'Butter Chicken', quantity: 1, unitPrice: new Prisma.Decimal('320.00'), lineTotal: new Prisma.Decimal('320.00') },
    ],
    offers: [],
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('cannot disclose another customer order and stops after get_order_details', async () => {
    mockedPrisma.order.findUnique.mockResolvedValue(sampleOrder);

    const res = await supportService.ask(
      { orderId, question: 'Where is my order? What is my delivery ETA?' },
      { userId: 'u-other', role: 'CUSTOMER', email: 'other@tomato.dev', customerId: 'cust-other' },
    );

    expect(res.answer.toLowerCase()).toContain('unavailable');
    expect(res.answer).not.toContain('PICKED_UP');
    expect(res.answer).not.toContain('rider-assigned');
    expect(res.answer).not.toContain('Butter Chicken');
    expect(res.delayClassification).toBeNull();
    // Only the initial ownership-checked tool should execute
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0].tool).toBe('get_order_details');
    expect(mockedLoc.getLatestLocation).not.toHaveBeenCalled();
  });

  test('fails closed when customer token lacks customerId', async () => {
    mockedPrisma.order.findUnique.mockResolvedValue(sampleOrder);

    const res = await supportService.ask(
      { orderId, question: 'Where is my order?' },
      { userId: 'u-malformed', role: 'CUSTOMER', email: 'x@tomato.dev' },
    );

    expect(res.answer.toLowerCase()).toContain('unavailable');
    expect(res.toolCalls).toHaveLength(1);
    expect(res.answer).not.toContain('PICKED_UP');
  });

  test('prevents unrelated RIDER or RESTAURANT from accessing another customer order', async () => {
    mockedPrisma.order.findUnique.mockResolvedValue(sampleOrder);

    const riderRes = await supportService.ask(
      { orderId, question: 'Where is this order?' },
      { userId: 'u-r2', role: 'RIDER', email: 'r2@tomato.dev', riderId: 'rider-other' },
    );
    expect(riderRes.answer.toLowerCase()).toContain('unavailable');
    expect(riderRes.toolCalls).toHaveLength(1);

    const restRes = await supportService.ask(
      { orderId, question: 'Where is this order?' },
      { userId: 'u-rest2', role: 'RESTAURANT', email: 'rest2@tomato.dev', restaurantId: 'rest-other' },
    );
    expect(restRes.answer.toLowerCase()).toContain('unavailable');
    expect(restRes.toolCalls).toHaveLength(1);
  });

  test('never fabricates missing rider location and clearly states it is unavailable', async () => {
    mockedPrisma.order.findUnique.mockResolvedValue(sampleOrder);
    mockedPrisma.orderStatusHistory.findMany.mockResolvedValue([
      { fromStatus: null, toStatus: 'PLACED', changedByRole: 'CUSTOMER', reason: null, createdAt: new Date() },
    ]);
    mockedLoc.getLatestLocation.mockResolvedValue(null);

    const res = await supportService.ask(
      { orderId, question: 'Where is my order?' },
      { userId: 'u-owner', role: 'CUSTOMER', email: 'alice@tomato.dev', customerId: 'cust-owner' },
    );

    expect(res.source).toBe('deterministic_fallback');
    expect(res.answer).toContain('PICKED_UP');
    expect(res.answer.toLowerCase()).toContain('unavailable');
    expect(res.answer).not.toContain('near coordinates');
    expect(res.data?.riderLocation.available).toBe(false);
    expect(res.toolCalls.map((t) => t.tool)).toEqual([
      'get_order_details',
      'get_order_status',
      'get_rider_location',
      'calculate_delivery_eta',
      'get_order_timeline',
      'classify_order_delay',
    ]);
  });

  test('answers ETA and location using grounded tool outputs when data exists', async () => {
    mockedPrisma.order.findUnique.mockResolvedValue(sampleOrder);
    mockedPrisma.orderStatusHistory.findMany.mockResolvedValue([]);
    mockedLoc.getLatestLocation.mockResolvedValue({
      riderId: 'rider-assigned',
      lat: 28.63,
      lng: 77.209,
      lastSeenAtMs: Date.now(),
      isOnline: true,
    });

    const res = await supportService.ask(
      { orderId, question: 'What is my delivery ETA?' },
      { userId: 'u-owner', role: 'CUSTOMER', email: 'alice@tomato.dev', customerId: 'cust-owner' },
    );

    expect(res.source).toBe('deterministic_fallback');
    expect(res.answer).toContain(`${res.data?.eta.etaMinutes} minutes`);
    expect(res.answer).toContain('28.6300');
    expect(res.answer).toContain('77.2090');
    expect(res.answer).toContain('rider-assigned');
  });

  test('does not make unsupported traffic claims when expectedTransitMinutes is unavailable', () => {
    const t0 = new Date('2026-12-22T10:00:00.000Z');
    const mins = (m: number) => new Date(t0.getTime() + m * 60_000);

    const res = classifyOrderDelay({
      status: 'PICKED_UP',
      paymentStatus: 'SUCCEEDED',
      dispatchStatus: 'ASSIGNED',
      placedAt: t0,
      acceptedAt: mins(1),
      readyAt: mins(10),
      pickedUpAt: mins(12),
      deliveredAt: null,
      restaurantAvgPrepMinutes: 15,
      expectedTransitMinutes: null,
      expiredOffersCount: 0,
      assignedRiderId: 'rider-1',
      now: mins(45),
    });

    expect(res.category).not.toBe('TRAFFIC_DELAY');
  });

  test('notes absence of live traffic feed when inferring possible traffic delay from timestamps', () => {
    const t0 = new Date('2026-12-22T10:00:00.000Z');
    const mins = (m: number) => new Date(t0.getTime() + m * 60_000);

    const res = classifyOrderDelay({
      status: 'PICKED_UP',
      paymentStatus: 'SUCCEEDED',
      dispatchStatus: 'ASSIGNED',
      placedAt: t0,
      acceptedAt: mins(1),
      readyAt: mins(10),
      pickedUpAt: mins(12),
      deliveredAt: null,
      restaurantAvgPrepMinutes: 15,
      expectedTransitMinutes: 10,
      expiredOffersCount: 0,
      assignedRiderId: 'rider-1',
      now: mins(45),
    });

    expect(res.category).toBe('TRAFFIC_DELAY');
    expect(res.confidence).toBe('LOW');
    expect(res.reason.toLowerCase()).toContain('no live traffic feed');
  });
});
