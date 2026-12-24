import { Coordinates, haversineDistanceKm } from '../../common/geo';

export interface BatchCandidateOrder {
  restaurantLocation: Coordinates;
  deliveryLocation: Coordinates;
}

export interface BatchCompatibilityResult {
  eligible: boolean;
  pickupDistanceKm: number;
  dropoffDistanceKm: number;
  corridorScore: number;
}

/**
 * Evaluates whether a second READY order can be batched onto a rider who already
 * holds an active order along a nearby pickup/dropoff corridor.
 */
export function evaluateBatchCompatibility(params: {
  existingOrder: BatchCandidateOrder;
  newOrder: BatchCandidateOrder;
  maxPickupDistanceKm: number;
  maxDropoffDistanceKm: number;
}): BatchCompatibilityResult {
  const pickupDistanceKm = haversineDistanceKm(
    params.existingOrder.restaurantLocation,
    params.newOrder.restaurantLocation,
  );
  const dropoffDistanceKm = haversineDistanceKm(
    params.existingOrder.deliveryLocation,
    params.newOrder.deliveryLocation,
  );

  const eligible =
    pickupDistanceKm <= params.maxPickupDistanceKm &&
    dropoffDistanceKm <= params.maxDropoffDistanceKm;

  // Lower score means a tighter combined pickup + dropoff corridor (less detour).
  const corridorScore = Number((pickupDistanceKm * 1.5 + dropoffDistanceKm).toFixed(4));

  return {
    eligible,
    pickupDistanceKm,
    dropoffDistanceKm,
    corridorScore,
  };
}
