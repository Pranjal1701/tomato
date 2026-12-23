import { OrderStatus, PaymentStatus, UserRole } from '@prisma/client';
import { ConflictError, ForbiddenError } from '../../common/errors';

/**
 * Explicit legal transition graph for the Tomato order lifecycle.
 *
 *   PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
 *
 * Cancellation rules:
 *   - CUSTOMER may cancel only while PLACED.
 *   - RESTAURANT may cancel while PLACED or ACCEPTED.
 *   - ADMIN may cancel any non-terminal order (PLACED, ACCEPTED, READY).
 *   - PICKED_UP, DELIVERED, and CANCELLED cannot be cancelled.
 */
export const ALLOWED_TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export interface TransitionContext {
  fromStatus: OrderStatus;
  toStatus: OrderStatus;
  actorRole: UserRole;
  paymentStatus: PaymentStatus;
  isRestaurantOwner: boolean;
  isAssignedRider: boolean;
  isOrderCustomer: boolean;
}

export function isLegalTransition(fromStatus: OrderStatus, toStatus: OrderStatus): boolean {
  const allowed = ALLOWED_TRANSITIONS[fromStatus];
  return allowed.includes(toStatus);
}

export function assertCanTransition(ctx: TransitionContext): void {
  const {
    fromStatus,
    toStatus,
    actorRole,
    paymentStatus,
    isRestaurantOwner,
    isAssignedRider,
    isOrderCustomer,
  } = ctx;

  if (!isLegalTransition(fromStatus, toStatus)) {
    throw new ConflictError(
      'ILLEGAL_STATE_TRANSITION',
      `Cannot transition order from ${fromStatus} to ${toStatus}`,
    );
  }

  // Cancellation rules
  if (toStatus === 'CANCELLED') {
    if (actorRole === 'ADMIN') {
      if (fromStatus === 'PICKED_UP' || fromStatus === 'DELIVERED') {
        throw new ConflictError(
          'CANCELLATION_NOT_ALLOWED',
          `Order cannot be cancelled once in ${fromStatus} state`,
        );
      }
      return;
    }

    if (actorRole === 'CUSTOMER') {
      if (!isOrderCustomer) {
        throw new ForbiddenError('You can only cancel your own orders');
      }
      if (fromStatus !== 'PLACED') {
        throw new ConflictError(
          'CANCELLATION_NOT_ALLOWED',
          `Customers can only cancel orders in PLACED state (current: ${fromStatus})`,
        );
      }
      return;
    }

    if (actorRole === 'RESTAURANT') {
      if (!isRestaurantOwner) {
        throw new ForbiddenError('You can only cancel orders belonging to your restaurant');
      }
      if (fromStatus !== 'PLACED' && fromStatus !== 'ACCEPTED') {
        throw new ConflictError(
          'CANCELLATION_NOT_ALLOWED',
          `Restaurants can only cancel orders in PLACED or ACCEPTED state (current: ${fromStatus})`,
        );
      }
      return;
    }

    throw new ForbiddenError('Riders are not permitted to cancel orders');
  }

  // Restaurant-controlled transitions
  if (toStatus === 'ACCEPTED' || toStatus === 'READY') {
    if (actorRole !== 'RESTAURANT' && actorRole !== 'ADMIN') {
      throw new ForbiddenError(
        `Only restaurant users can transition an order to ${toStatus}`,
        'INSUFFICIENT_ROLE',
      );
    }
    if (actorRole === 'RESTAURANT' && !isRestaurantOwner) {
      throw new ForbiddenError(
        'You can only update orders belonging to your restaurant',
        'NOT_ORDER_RESTAURANT',
      );
    }
    if (toStatus === 'ACCEPTED' && paymentStatus !== 'SUCCEEDED') {
      throw new ConflictError(
        'PAYMENT_REQUIRED',
        `Order cannot be accepted before payment succeeds (current payment status: ${paymentStatus})`,
      );
    }
    return;
  }

  // Rider-controlled transitions
  if (toStatus === 'PICKED_UP' || toStatus === 'DELIVERED') {
    if (actorRole !== 'RIDER' && actorRole !== 'ADMIN') {
      throw new ForbiddenError(
        `Only the assigned rider can transition an order to ${toStatus}`,
        'INSUFFICIENT_ROLE',
      );
    }
    if (actorRole === 'RIDER' && !isAssignedRider) {
      throw new ForbiddenError(
        'Only the rider assigned to this order can perform this transition',
        'NOT_ASSIGNED_RIDER',
      );
    }
  }
}

export function getTimestampFieldForStatus(
  status: OrderStatus,
): 'acceptedAt' | 'readyAt' | 'pickedUpAt' | 'deliveredAt' | 'cancelledAt' | null {
  switch (status) {
    case 'ACCEPTED':
      return 'acceptedAt';
    case 'READY':
      return 'readyAt';
    case 'PICKED_UP':
      return 'pickedUpAt';
    case 'DELIVERED':
      return 'deliveredAt';
    case 'CANCELLED':
      return 'cancelledAt';
    default:
      return null;
  }
}
