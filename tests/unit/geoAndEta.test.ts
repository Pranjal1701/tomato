import {
  calculateEtaMinutes,
  haversineDistanceKm,
  isValidCoordinates,
} from '../../src/common/geo';

describe('Geo and Deterministic ETA utilities', () => {
  test('validates latitude and longitude bounds', () => {
    expect(isValidCoordinates(28.6139, 77.209)).toBe(true);
    expect(isValidCoordinates(-90, -180)).toBe(true);
    expect(isValidCoordinates(90, 180)).toBe(true);
    expect(isValidCoordinates(91, 77.209)).toBe(false);
    expect(isValidCoordinates(28.6139, 181)).toBe(false);
    expect(isValidCoordinates(Number.NaN, 77)).toBe(false);
  });

  test('computes accurate Haversine distance', () => {
    // New Delhi center to ~11.1km north (0.1 degree latitude)
    const dist = haversineDistanceKm({ lat: 28.6, lng: 77.2 }, { lat: 28.7, lng: 77.2 });
    expect(dist).toBeGreaterThan(10.8);
    expect(dist).toBeLessThan(11.4);
    expect(haversineDistanceKm({ lat: 28.6, lng: 77.2 }, { lat: 28.6, lng: 77.2 })).toBe(0);
  });

  test('calculates deterministic ETA based on actual rider location and order status', () => {
    const restaurant = { lat: 28.6139, lng: 77.209 };
    const delivery = { lat: 28.6539, lng: 77.209 }; // ~4.45 km away
    const closeRider = { lat: 28.6439, lng: 77.209 }; // ~1.11 km away
    const farRider = { lat: 28.6139, lng: 77.209 }; // ~4.45 km away

    const closeEta = calculateEtaMinutes({
      orderStatus: 'PICKED_UP',
      riderLocation: closeRider,
      restaurantLocation: restaurant,
      deliveryLocation: delivery,
      speedKmph: 25,
    });
    const farEta = calculateEtaMinutes({
      orderStatus: 'PICKED_UP',
      riderLocation: farRider,
      restaurantLocation: restaurant,
      deliveryLocation: delivery,
      speedKmph: 25,
    });

    expect(closeEta).not.toBeNull();
    expect(farEta).not.toBeNull();
    expect(closeEta!).toBeLessThan(farEta!);

    expect(
      calculateEtaMinutes({
        orderStatus: 'DELIVERED',
        riderLocation: delivery,
        restaurantLocation: restaurant,
        deliveryLocation: delivery,
      }),
    ).toBe(0);

    expect(
      calculateEtaMinutes({
        orderStatus: 'CANCELLED',
        riderLocation: null,
        restaurantLocation: restaurant,
        deliveryLocation: delivery,
      }),
    ).toBeNull();
  });
});
