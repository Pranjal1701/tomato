import { DispatchStatus, OrderStatus, PaymentStatus } from '@prisma/client';

export type DelayCategory =
  | 'PAYMENT_DELAY'
  | 'RESTAURANT_PREP_DELAY'
  | 'RIDER_UNAVAILABILITY'
  | 'DISPATCH_DELAY'
  | 'TRAFFIC_DELAY'
  | 'ON_TIME'
  | 'UNKNOWN';

export interface DelayClassificationInput {
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  dispatchStatus: DispatchStatus;
  placedAt: Date;
  acceptedAt: Date | null;
  readyAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  restaurantAvgPrepMinutes: number;
  expectedTransitMinutes?: number | null;
  expiredOffersCount: number;
  assignedRiderId: string | null;
  now?: Date;
}

export interface DelayClassificationResult {
  category: DelayCategory;
  isDelayed: boolean;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  reason: string;
  evidence: Record<string, number | string | boolean | null>;
}

const MS_PER_MIN = 60_000;

function diffMinutes(start: Date | null, end: Date | null): number | null {
  if (!start || !end) return null;
  return Number(((end.getTime() - start.getTime()) / MS_PER_MIN).toFixed(2));
}

/**
 * Deterministic delay classifier strictly grounded in actual order timestamps and dispatch events.
 * Marks uncertain situations as UNKNOWN rather than speculating.
 */
export function classifyOrderDelay(input: DelayClassificationInput): DelayClassificationResult {
  const now = input.now ?? new Date();
  const paymentWaitMins = diffMinutes(input.placedAt, input.acceptedAt ?? now);
  const prepMins = input.acceptedAt
    ? diffMinutes(input.acceptedAt, input.readyAt ?? now)
    : null;
  const dispatchWaitMins = input.readyAt
    ? diffMinutes(input.readyAt, input.pickedUpAt ?? now)
    : null;
  const transitMins = input.pickedUpAt
    ? diffMinutes(input.pickedUpAt, input.deliveredAt ?? now)
    : null;

  const evidence: DelayClassificationResult['evidence'] = {
    status: input.status,
    paymentStatus: input.paymentStatus,
    dispatchStatus: input.dispatchStatus,
    paymentWaitMinutes: paymentWaitMins,
    prepMinutes: prepMins,
    restaurantAvgPrepMinutes: input.restaurantAvgPrepMinutes,
    dispatchWaitMinutes: dispatchWaitMins,
    transitMinutes: transitMins,
    expectedTransitMinutes: input.expectedTransitMinutes ?? null,
    expiredOffersCount: input.expiredOffersCount,
    hasAssignedRider: input.assignedRiderId !== null,
  };

  if (input.status === 'CANCELLED') {
    return {
      category: 'UNKNOWN',
      isDelayed: false,
      confidence: 'HIGH',
      reason: 'Order was cancelled; delay classification is not applicable.',
      evidence,
    };
  }

  // 1. Payment delay
  if (input.status === 'PLACED' && input.paymentStatus !== 'SUCCEEDED' && (paymentWaitMins ?? 0) >= 3) {
    return {
      category: 'PAYMENT_DELAY',
      isDelayed: true,
      confidence: 'HIGH',
      reason: `Order has been awaiting successful payment (${input.paymentStatus}) for ${paymentWaitMins} minutes.`,
      evidence,
    };
  }

  // 2. Rider unavailability (explicitly exhausted or multiple expired offers without assignment)
  if (
    input.status === 'READY' &&
    !input.assignedRiderId &&
    (input.dispatchStatus === 'EXHAUSTED' || input.expiredOffersCount >= 2)
  ) {
    return {
      category: 'RIDER_UNAVAILABILITY',
      isDelayed: true,
      confidence: 'HIGH',
      reason: `Order is ready but no rider has accepted yet (dispatch status: ${input.dispatchStatus}, expired offers: ${input.expiredOffersCount}).`,
      evidence,
    };
  }

  // 3. Dispatch delay (waiting in READY past 5 minutes without pickup)
  if (
    (input.status === 'READY' || (input.readyAt && input.pickedUpAt)) &&
    dispatchWaitMins !== null &&
    dispatchWaitMins >= 5
  ) {
    return {
      category: input.expiredOffersCount > 0 ? 'RIDER_UNAVAILABILITY' : 'DISPATCH_DELAY',
      isDelayed: true,
      confidence: input.expiredOffersCount > 0 ? 'HIGH' : 'MEDIUM',
      reason: `Order waited ${dispatchWaitMins} minutes after becoming ready before rider pickup (expired offers: ${input.expiredOffersCount}).`,
      evidence,
    };
  }

  // 4. Restaurant preparation delay
  const prepThreshold = Math.max(input.restaurantAvgPrepMinutes + 5, 10);
  if (prepMins !== null && prepMins > prepThreshold) {
    return {
      category: 'RESTAURANT_PREP_DELAY',
      isDelayed: true,
      confidence: 'HIGH',
      reason: `Restaurant preparation took ${prepMins} minutes, exceeding expected baseline (${input.restaurantAvgPrepMinutes} min).`,
      evidence,
    };
  }

  // 5. Possible traffic-related delay (inferred strictly from elapsed transit vs distance estimate)
  if (
    transitMins !== null &&
    input.expectedTransitMinutes !== null &&
    input.expectedTransitMinutes !== undefined &&
    transitMins > Math.max(input.expectedTransitMinutes * 1.4, input.expectedTransitMinutes + 8)
  ) {
    return {
      category: 'TRAFFIC_DELAY',
      isDelayed: true,
      confidence: 'LOW',
      reason: `In-transit duration (${transitMins} min) exceeds distance-based estimate (${input.expectedTransitMinutes} min). Possible traffic or route delay inferred from timestamps (no live traffic feed available).`,
      evidence,
    };
  }

  // 6. On-time check
  if (
    input.status === 'DELIVERED' ||
    ((paymentWaitMins ?? 0) < 3 &&
      (prepMins ?? 0) <= prepThreshold &&
      (dispatchWaitMins ?? 0) < 5)
  ) {
    return {
      category: 'ON_TIME',
      isDelayed: false,
      confidence: 'MEDIUM',
      reason: 'Order timestamps are currently within expected operational thresholds.',
      evidence,
    };
  }

  return {
    category: 'UNKNOWN',
    isDelayed: false,
    confidence: 'LOW',
    reason: 'Insufficient timestamp or event evidence to determine a specific delay cause.',
    evidence,
  };
}
