import { assertCanTransition, isLegalTransition } from '../../src/modules/orders/orderStateMachine';
import { ConflictError, ForbiddenError } from '../../src/common/errors';

describe('Order State Machine', () => {
  describe('Legal transitions', () => {
    test('allows full forward lifecycle PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED', () => {
      expect(isLegalTransition('PLACED', 'ACCEPTED')).toBe(true);
      expect(isLegalTransition('ACCEPTED', 'READY')).toBe(true);
      expect(isLegalTransition('READY', 'PICKED_UP')).toBe(true);
      expect(isLegalTransition('PICKED_UP', 'DELIVERED')).toBe(true);
    });

    test('restaurant owner can accept a paid PLACED order', () => {
      expect(() =>
        assertCanTransition({
          fromStatus: 'PLACED',
          toStatus: 'ACCEPTED',
          actorRole: 'RESTAURANT',
          paymentStatus: 'SUCCEEDED',
          isRestaurantOwner: true,
          isAssignedRider: false,
          isOrderCustomer: false,
        }),
      ).not.toThrow();
    });

    test('restaurant owner can mark ACCEPTED order as READY', () => {
      expect(() =>
        assertCanTransition({
          fromStatus: 'ACCEPTED',
          toStatus: 'READY',
          actorRole: 'RESTAURANT',
          paymentStatus: 'SUCCEEDED',
          isRestaurantOwner: true,
          isAssignedRider: false,
          isOrderCustomer: false,
        }),
      ).not.toThrow();
    });

    test('assigned rider can mark READY -> PICKED_UP -> DELIVERED', () => {
      expect(() =>
        assertCanTransition({
          fromStatus: 'READY',
          toStatus: 'PICKED_UP',
          actorRole: 'RIDER',
          paymentStatus: 'SUCCEEDED',
          isRestaurantOwner: false,
          isAssignedRider: true,
          isOrderCustomer: false,
        }),
      ).not.toThrow();

      expect(() =>
        assertCanTransition({
          fromStatus: 'PICKED_UP',
          toStatus: 'DELIVERED',
          actorRole: 'RIDER',
          paymentStatus: 'SUCCEEDED',
          isRestaurantOwner: false,
          isAssignedRider: true,
          isOrderCustomer: false,
        }),
      ).not.toThrow();
    });

    test('explicit cancellation rules allow valid actors', () => {
      expect(() =>
        assertCanTransition({
          fromStatus: 'PLACED',
          toStatus: 'CANCELLED',
          actorRole: 'CUSTOMER',
          paymentStatus: 'PENDING',
          isRestaurantOwner: false,
          isAssignedRider: false,
          isOrderCustomer: true,
        }),
      ).not.toThrow();

      expect(() =>
        assertCanTransition({
          fromStatus: 'ACCEPTED',
          toStatus: 'CANCELLED',
          actorRole: 'RESTAURANT',
          paymentStatus: 'SUCCEEDED',
          isRestaurantOwner: true,
          isAssignedRider: false,
          isOrderCustomer: false,
        }),
      ).not.toThrow();

      expect(() =>
        assertCanTransition({
          fromStatus: 'READY',
          toStatus: 'CANCELLED',
          actorRole: 'ADMIN',
          paymentStatus: 'SUCCEEDED',
          isRestaurantOwner: false,
          isAssignedRider: false,
          isOrderCustomer: false,
        }),
      ).not.toThrow();
    });
  });

  describe('Illegal transitions and RBAC enforcement', () => {
    test('rejects skipping states or moving backwards with ConflictError (409)', () => {
      expect(isLegalTransition('PLACED', 'READY')).toBe(false);
      expect(isLegalTransition('PLACED', 'DELIVERED')).toBe(false);
      expect(isLegalTransition('READY', 'ACCEPTED')).toBe(false);
      expect(isLegalTransition('DELIVERED', 'CANCELLED')).toBe(false);
      expect(isLegalTransition('CANCELLED', 'ACCEPTED')).toBe(false);
      expect(isLegalTransition('PICKED_UP', 'CANCELLED')).toBe(false);

      expect(() =>
        assertCanTransition({
          fromStatus: 'PLACED',
          toStatus: 'DELIVERED',
          actorRole: 'ADMIN',
          paymentStatus: 'SUCCEEDED',
          isRestaurantOwner: false,
          isAssignedRider: false,
          isOrderCustomer: false,
        }),
      ).toThrow(ConflictError);
    });

    test('rejects accepting an order before payment succeeds (409)', () => {
      expect(() =>
        assertCanTransition({
          fromStatus: 'PLACED',
          toStatus: 'ACCEPTED',
          actorRole: 'RESTAURANT',
          paymentStatus: 'PENDING',
          isRestaurantOwner: true,
          isAssignedRider: false,
          isOrderCustomer: false,
        }),
      ).toThrow(ConflictError);
    });

    test('rejects customer or non-owner restaurant from accepting/preparing orders (403)', () => {
      expect(() =>
        assertCanTransition({
          fromStatus: 'PLACED',
          toStatus: 'ACCEPTED',
          actorRole: 'CUSTOMER',
          paymentStatus: 'SUCCEEDED',
          isRestaurantOwner: false,
          isAssignedRider: false,
          isOrderCustomer: true,
        }),
      ).toThrow(ForbiddenError);

      expect(() =>
        assertCanTransition({
          fromStatus: 'PLACED',
          toStatus: 'ACCEPTED',
          actorRole: 'RESTAURANT',
          paymentStatus: 'SUCCEEDED',
          isRestaurantOwner: false,
          isAssignedRider: false,
          isOrderCustomer: false,
        }),
      ).toThrow(ForbiddenError);
    });

    test('rejects unassigned rider from picking up or delivering order (403)', () => {
      expect(() =>
        assertCanTransition({
          fromStatus: 'READY',
          toStatus: 'PICKED_UP',
          actorRole: 'RIDER',
          paymentStatus: 'SUCCEEDED',
          isRestaurantOwner: false,
          isAssignedRider: false,
          isOrderCustomer: false,
        }),
      ).toThrow(ForbiddenError);
    });

    test('rejects customer cancelling after ACCEPTED (409)', () => {
      expect(() =>
        assertCanTransition({
          fromStatus: 'ACCEPTED',
          toStatus: 'CANCELLED',
          actorRole: 'CUSTOMER',
          paymentStatus: 'SUCCEEDED',
          isRestaurantOwner: false,
          isAssignedRider: false,
          isOrderCustomer: true,
        }),
      ).toThrow(ConflictError);
    });

    test('rejects rider cancelling orders (403)', () => {
      expect(() =>
        assertCanTransition({
          fromStatus: 'READY',
          toStatus: 'CANCELLED',
          actorRole: 'RIDER',
          paymentStatus: 'SUCCEEDED',
          isRestaurantOwner: false,
          isAssignedRider: true,
          isOrderCustomer: false,
        }),
      ).toThrow(ForbiddenError);
    });
  });
});
