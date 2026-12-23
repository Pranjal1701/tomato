import { classifyOrderDelay } from '../../src/modules/analytics/delayClassifier';

describe('Operations Delay Classifier', () => {
  const t0 = new Date('2026-12-21T10:00:00.000Z');
  const mins = (m: number) => new Date(t0.getTime() + m * 60_000);

  test('classifies PAYMENT_DELAY when order remains PLACED unpaid', () => {
    const res = classifyOrderDelay({
      status: 'PLACED',
      paymentStatus: 'PENDING',
      dispatchStatus: 'IDLE',
      placedAt: t0,
      acceptedAt: null,
      readyAt: null,
      pickedUpAt: null,
      deliveredAt: null,
      restaurantAvgPrepMinutes: 15,
      expiredOffersCount: 0,
      assignedRiderId: null,
      now: mins(6),
    });
    expect(res.category).toBe('PAYMENT_DELAY');
    expect(res.isDelayed).toBe(true);
  });

  test('classifies RESTAURANT_PREP_DELAY when prep exceeds expected baseline', () => {
    const res = classifyOrderDelay({
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
      dispatchStatus: 'OFFERING',
      placedAt: t0,
      acceptedAt: mins(1),
      readyAt: mins(30),
      pickedUpAt: null,
      deliveredAt: null,
      restaurantAvgPrepMinutes: 15,
      expiredOffersCount: 0,
      assignedRiderId: null,
      now: mins(31),
    });
    expect(res.category).toBe('RESTAURANT_PREP_DELAY');
    expect(res.isDelayed).toBe(true);
  });

  test('classifies RIDER_UNAVAILABILITY when dispatch is EXHAUSTED or offers expired', () => {
    const res = classifyOrderDelay({
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
      dispatchStatus: 'EXHAUSTED',
      placedAt: t0,
      acceptedAt: mins(1),
      readyAt: mins(12),
      pickedUpAt: null,
      deliveredAt: null,
      restaurantAvgPrepMinutes: 15,
      expiredOffersCount: 3,
      assignedRiderId: null,
      now: mins(14),
    });
    expect(res.category).toBe('RIDER_UNAVAILABILITY');
    expect(res.isDelayed).toBe(true);
  });

  test('classifies DISPATCH_DELAY when READY order waits >= 5 min without pickup', () => {
    const res = classifyOrderDelay({
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
      dispatchStatus: 'OFFERING',
      placedAt: t0,
      acceptedAt: mins(1),
      readyAt: mins(12),
      pickedUpAt: null,
      deliveredAt: null,
      restaurantAvgPrepMinutes: 15,
      expiredOffersCount: 0,
      assignedRiderId: 'rider-1',
      now: mins(20),
    });
    expect(res.category).toBe('DISPATCH_DELAY');
    expect(res.isDelayed).toBe(true);
  });

  test('classifies TRAFFIC_DELAY when transit significantly exceeds expected duration', () => {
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
      now: mins(35),
    });
    expect(res.category).toBe('TRAFFIC_DELAY');
    expect(res.isDelayed).toBe(true);
  });

  test('classifies ON_TIME when within operational thresholds', () => {
    const res = classifyOrderDelay({
      status: 'ACCEPTED',
      paymentStatus: 'SUCCEEDED',
      dispatchStatus: 'IDLE',
      placedAt: t0,
      acceptedAt: mins(1),
      readyAt: null,
      pickedUpAt: null,
      deliveredAt: null,
      restaurantAvgPrepMinutes: 15,
      expiredOffersCount: 0,
      assignedRiderId: null,
      now: mins(8),
    });
    expect(res.category).toBe('ON_TIME');
    expect(res.isDelayed).toBe(false);
  });

  test('classifies CANCELLED as UNKNOWN rather than speculating', () => {
    const res = classifyOrderDelay({
      status: 'CANCELLED',
      paymentStatus: 'PENDING',
      dispatchStatus: 'IDLE',
      placedAt: t0,
      acceptedAt: null,
      readyAt: null,
      pickedUpAt: null,
      deliveredAt: null,
      restaurantAvgPrepMinutes: 15,
      expiredOffersCount: 0,
      assignedRiderId: null,
      now: mins(10),
    });
    expect(res.category).toBe('UNKNOWN');
  });
});
