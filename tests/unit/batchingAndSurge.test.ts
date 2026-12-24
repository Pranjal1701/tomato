import { evaluateBatchCompatibility } from '../../src/modules/dispatch/batching';
import { calculateSurgeMetrics } from '../../src/modules/dispatch/surge';

describe('Bonus: Route Batching & Surge-Aware Dispatch', () => {
  test('approves batching when pickup and dropoff corridors are close', () => {
    const result = evaluateBatchCompatibility({
      existingOrder: {
        restaurantLocation: { lat: 28.6139, lng: 77.209 },
        deliveryLocation: { lat: 28.63, lng: 77.22 },
      },
      newOrder: {
        restaurantLocation: { lat: 28.615, lng: 77.21 }, // ~0.16 km away
        deliveryLocation: { lat: 28.632, lng: 77.222 }, // ~0.30 km away
      },
      maxPickupDistanceKm: 2,
      maxDropoffDistanceKm: 3,
    });

    expect(result.eligible).toBe(true);
    expect(result.pickupDistanceKm).toBeLessThan(0.5);
    expect(result.dropoffDistanceKm).toBeLessThan(0.5);
  });

  test('rejects batching when pickup or dropoff exceeds configured corridor thresholds', () => {
    const farDropoff = evaluateBatchCompatibility({
      existingOrder: {
        restaurantLocation: { lat: 28.6139, lng: 77.209 },
        deliveryLocation: { lat: 28.63, lng: 77.22 },
      },
      newOrder: {
        restaurantLocation: { lat: 28.614, lng: 77.209 },
        deliveryLocation: { lat: 28.7, lng: 77.3 }, // > 10 km away
      },
      maxPickupDistanceKm: 2,
      maxDropoffDistanceKm: 3,
    });
    expect(farDropoff.eligible).toBe(false);

    const farPickup = evaluateBatchCompatibility({
      existingOrder: {
        restaurantLocation: { lat: 28.6139, lng: 77.209 },
        deliveryLocation: { lat: 28.63, lng: 77.22 },
      },
      newOrder: {
        restaurantLocation: { lat: 28.66, lng: 77.25 }, // > 6 km away
        deliveryLocation: { lat: 28.631, lng: 77.221 },
      },
      maxPickupDistanceKm: 2,
      maxDropoffDistanceKm: 3,
    });
    expect(farPickup.eligible).toBe(false);
  });

  test('computes deterministic surge tiers and caps expanded search radius', () => {
    expect(
      calculateSurgeMetrics({
        pendingReadyOrders: 5,
        availableOnlineRiders: 10,
        baseSearchRadiusKm: 5,
        maxSearchRadiusKm: 15,
      }),
    ).toMatchObject({ level: 'NORMAL', surgeMultiplier: 1.0, effectiveSearchRadiusKm: 5 });

    expect(
      calculateSurgeMetrics({
        pendingReadyOrders: 15,
        availableOnlineRiders: 10,
        baseSearchRadiusKm: 5,
        maxSearchRadiusKm: 15,
      }),
    ).toMatchObject({ level: 'MODERATE', surgeMultiplier: 1.25, effectiveSearchRadiusKm: 7 });

    expect(
      calculateSurgeMetrics({
        pendingReadyOrders: 25,
        availableOnlineRiders: 10,
        baseSearchRadiusKm: 5,
        maxSearchRadiusKm: 15,
      }),
    ).toMatchObject({ level: 'HIGH', surgeMultiplier: 1.5, effectiveSearchRadiusKm: 10 });

    expect(
      calculateSurgeMetrics({
        pendingReadyOrders: 40,
        availableOnlineRiders: 10,
        baseSearchRadiusKm: 5,
        maxSearchRadiusKm: 12,
      }),
    ).toMatchObject({ level: 'CRITICAL', surgeMultiplier: 2.0, effectiveSearchRadiusKm: 12 });
  });
});
