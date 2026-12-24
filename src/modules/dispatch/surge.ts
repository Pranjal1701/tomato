export type SurgeLevel = 'NORMAL' | 'MODERATE' | 'HIGH' | 'CRITICAL';

export interface SurgeMetrics {
  pendingReadyOrders: number;
  availableOnlineRiders: number;
  demandSupplyRatio: number;
  level: SurgeLevel;
  surgeMultiplier: number;
  radiusExpansionKm: number;
  effectiveSearchRadiusKm: number;
}

/**
 * Computes deterministic surge-aware dispatch parameters from live demand (READY unassigned
 * orders) vs. supply (online riders nearby). Automatically widens the search radius during
 * demand spikes so orders still match within seconds.
 */
export function calculateSurgeMetrics(params: {
  pendingReadyOrders: number;
  availableOnlineRiders: number;
  baseSearchRadiusKm: number;
  maxSearchRadiusKm: number;
}): SurgeMetrics {
  const pendingReadyOrders = Math.max(0, Math.floor(params.pendingReadyOrders));
  const availableOnlineRiders = Math.max(0, Math.floor(params.availableOnlineRiders));
  const demandSupplyRatio = Number(
    (pendingReadyOrders / Math.max(availableOnlineRiders, 1)).toFixed(2),
  );

  let level: SurgeLevel = 'NORMAL';
  let surgeMultiplier = 1.0;
  let radiusExpansionKm = 0;

  if (demandSupplyRatio > 3.5) {
    level = 'CRITICAL';
    surgeMultiplier = 2.0;
    radiusExpansionKm = 8;
  } else if (demandSupplyRatio > 2.0) {
    level = 'HIGH';
    surgeMultiplier = 1.5;
    radiusExpansionKm = 5;
  } else if (demandSupplyRatio > 1.0) {
    level = 'MODERATE';
    surgeMultiplier = 1.25;
    radiusExpansionKm = 2;
  }

  const effectiveSearchRadiusKm = Math.min(
    params.maxSearchRadiusKm,
    params.baseSearchRadiusKm + radiusExpansionKm,
  );

  return {
    pendingReadyOrders,
    availableOnlineRiders,
    demandSupplyRatio,
    level,
    surgeMultiplier,
    radiusExpansionKm,
    effectiveSearchRadiusKm,
  };
}
