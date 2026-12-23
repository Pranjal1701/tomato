export interface Coordinates {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_KM = 6371;

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

/**
 * Computes great-circle distance in kilometers between two coordinates using the Haversine formula.
 */
export function haversineDistanceKm(from: Coordinates, to: Coordinates): number {
  const dLat = toRadians(to.lat - from.lat);
  const dLng = toRadians(to.lng - from.lng);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(from.lat)) *
      Math.cos(toRadians(to.lat)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Number((EARTH_RADIUS_KM * c).toFixed(4));
}

export function isValidCoordinates(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

export interface EtaInput {
  orderStatus: 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
  riderLocation: Coordinates | null;
  restaurantLocation: Coordinates;
  deliveryLocation: Coordinates;
  speedKmph?: number;
  pickupOverheadMinutes?: number;
  restaurantAvgPrepMinutes?: number;
}

/**
 * Calculates a deterministic distance-based ETA in minutes.
 * Never fabricates or randomizes values; returns null when order is cancelled.
 */
export function calculateEtaMinutes(input: EtaInput): number | null {
  const {
    orderStatus,
    riderLocation,
    restaurantLocation,
    deliveryLocation,
    speedKmph = 25,
    pickupOverheadMinutes = 5,
    restaurantAvgPrepMinutes = 15,
  } = input;

  if (orderStatus === 'DELIVERED') {
    return 0;
  }
  if (orderStatus === 'CANCELLED') {
    return null;
  }

  const effectiveSpeed = speedKmph > 0 ? speedKmph : 25;
  const restaurantToCustomerKm = haversineDistanceKm(restaurantLocation, deliveryLocation);
  const deliveryLegMinutes = (restaurantToCustomerKm / effectiveSpeed) * 60;

  if (orderStatus === 'PICKED_UP') {
    const startPoint = riderLocation ?? restaurantLocation;
    const remainingKm = haversineDistanceKm(startPoint, deliveryLocation);
    return Math.max(1, Math.ceil((remainingKm / effectiveSpeed) * 60));
  }

  if (orderStatus === 'READY') {
    if (riderLocation) {
      const toRestaurantKm = haversineDistanceKm(riderLocation, restaurantLocation);
      const pickupLegMinutes = (toRestaurantKm / effectiveSpeed) * 60;
      return Math.max(1, Math.ceil(pickupLegMinutes + pickupOverheadMinutes + deliveryLegMinutes));
    }
    return Math.max(1, Math.ceil(pickupOverheadMinutes + 3 + deliveryLegMinutes));
  }

  if (orderStatus === 'ACCEPTED') {
    return Math.max(
      1,
      Math.ceil(restaurantAvgPrepMinutes + pickupOverheadMinutes + deliveryLegMinutes),
    );
  }

  // PLACED
  return Math.max(
    1,
    Math.ceil(restaurantAvgPrepMinutes + pickupOverheadMinutes + 2 + deliveryLegMinutes),
  );
}
