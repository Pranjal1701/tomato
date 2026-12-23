import { env } from '../../config/env';
import { ensureRedisConnected, redis } from '../../config/redis';
import { Coordinates, haversineDistanceKm, isValidCoordinates } from '../../common/geo';
import { BadRequestError } from '../../common/errors';

export const RIDERS_GEO_KEY = 'riders:geo';
export const RIDERS_LAST_SEEN_KEY = 'riders:last_seen';

export function riderMetaKey(riderId: string): string {
  return `riders:meta:${riderId}`;
}

export function riderActiveOrdersKey(riderId: string): string {
  return `riders:active_orders:${riderId}`;
}

export interface RiderLocationSnapshot {
  riderId: string;
  lat: number;
  lng: number;
  lastSeenAtMs: number;
  isOnline: boolean;
}

export interface NearbyRiderCandidate {
  riderId: string;
  lat: number;
  lng: number;
  distanceKm: number;
  lastSeenAtMs: number;
}

export function isRiderOnline(
  lastSeenAtMs: number | null,
  nowMs = Date.now(),
  thresholdSeconds = env.RIDER_OFFLINE_THRESHOLD_SECONDS,
): boolean {
  if (lastSeenAtMs === null || !Number.isFinite(lastSeenAtMs)) {
    return false;
  }
  return nowMs - lastSeenAtMs <= thresholdSeconds * 1000;
}

export class RiderLocationService {
  /**
   * Stores the rider's latest coordinates in Redis GEO and updates last-seen metadata.
   * Deliberately avoids writing to PostgreSQL on every 5-second location ping.
   */
  async updateLocation(
    riderId: string,
    lat: number,
    lng: number,
    nowMs = Date.now(),
  ): Promise<RiderLocationSnapshot> {
    if (!isValidCoordinates(lat, lng)) {
      throw new BadRequestError(
        'INVALID_COORDINATES',
        'Coordinates must have latitude in [-90, 90] and longitude in [-180, 180]',
      );
    }

    await ensureRedisConnected(redis);

    const pipeline = redis.pipeline();
    // Redis GEOADD takes longitude FIRST, then latitude.
    pipeline.geoadd(RIDERS_GEO_KEY, lng, lat, riderId);
    pipeline.zadd(RIDERS_LAST_SEEN_KEY, nowMs, riderId);
    pipeline.hset(riderMetaKey(riderId), {
      lat: String(lat),
      lng: String(lng),
      lastSeenAtMs: String(nowMs),
    });
    // Expire metadata well after the offline threshold if rider disappears forever.
    pipeline.expire(riderMetaKey(riderId), Math.max(env.RIDER_OFFLINE_THRESHOLD_SECONDS * 10, 600));
    await pipeline.exec();

    return {
      riderId,
      lat,
      lng,
      lastSeenAtMs: nowMs,
      isOnline: true,
    };
  }

  /**
   * Fetches the rider's latest location from Redis and computes online status
   * using the configured offline threshold (default 60s).
   */
  async getLatestLocation(
    riderId: string,
    nowMs = Date.now(),
  ): Promise<RiderLocationSnapshot | null> {
    await ensureRedisConnected(redis);
    const meta = await redis.hgetall(riderMetaKey(riderId));
    if (!meta || !meta.lat || !meta.lng || !meta.lastSeenAtMs) {
      return null;
    }

    const lat = Number(meta.lat);
    const lng = Number(meta.lng);
    const lastSeenAtMs = Number(meta.lastSeenAtMs);

    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(lastSeenAtMs)) {
      return null;
    }

    return {
      riderId,
      lat,
      lng,
      lastSeenAtMs,
      isOnline: isRiderOnline(lastSeenAtMs, nowMs),
    };
  }

  /**
   * Uses Redis GEOSEARCH to discover nearby riders, then filters out stale/offline riders
   * whose lastSeenAtMs exceeds RIDER_OFFLINE_THRESHOLD_SECONDS (default 60s).
   *
   * NOTE: Redis GEO is used ONLY for candidate discovery and distance sorting.
   * Final eligibility (availability, capacity, active assignments) is ALWAYS verified
   * inside PostgreSQL transactions under row-level locks.
   */
  async findNearbyOnlineRiders(
    center: Coordinates,
    radiusKm: number,
    options?: {
      limit?: number;
      excludeRiderIds?: Set<string>;
      nowMs?: number;
    },
  ): Promise<NearbyRiderCandidate[]> {
    await ensureRedisConnected(redis);
    const nowMs = options?.nowMs ?? Date.now();
    const limit = options?.limit ?? 100;
    const excludeRiderIds = options?.excludeRiderIds ?? new Set<string>();

    // Prefer GEOSEARCH (Redis 6.2+) and fall back to GEORADIUS (Redis 6.0.x compatibility).
    let rawResults: Array<[string, string, [string, string]]>;
    try {
      rawResults = (await redis.call(
        'GEOSEARCH',
        RIDERS_GEO_KEY,
        'FROMLONLAT',
        String(center.lng),
        String(center.lat),
        'BYRADIUS',
        String(radiusKm),
        'km',
        'ASC',
        'WITHCOORD',
        'WITHDIST',
        'COUNT',
        String(limit),
      )) as Array<[string, string, [string, string]]>;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes('unknown command')) {
        throw err;
      }
      rawResults = (await redis.call(
        'GEORADIUS',
        RIDERS_GEO_KEY,
        String(center.lng),
        String(center.lat),
        String(radiusKm),
        'km',
        'WITHCOORD',
        'WITHDIST',
        'COUNT',
        String(limit),
        'ASC',
      )) as Array<[string, string, [string, string]]>;
    }

    if (!Array.isArray(rawResults) || rawResults.length === 0) {
      return [];
    }

    const candidateEntries: Array<{
      riderId: string;
      distanceKm: number;
      lng: number;
      lat: number;
    }> = [];

    for (const entry of rawResults) {
      const [riderId, distStr, coords] = entry;
      if (excludeRiderIds.has(riderId)) continue;
      const lng = Number(coords[0]);
      const lat = Number(coords[1]);
      const distanceKm = Number(distStr);
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;
      candidateEntries.push({
        riderId,
        lat,
        lng,
        distanceKm: Number.isFinite(distanceKm)
          ? distanceKm
          : haversineDistanceKm(center, { lat, lng }),
      });
    }

    if (candidateEntries.length === 0) {
      return [];
    }

    // Batch-check last-seen timestamps via a single ZMSCORE pipeline/command
    const pipeline = redis.pipeline();
    for (const c of candidateEntries) {
      pipeline.zscore(RIDERS_LAST_SEEN_KEY, c.riderId);
    }
    const scoreResults = await pipeline.exec();

    const onlineCandidates: NearbyRiderCandidate[] = [];
    for (let i = 0; i < candidateEntries.length; i++) {
      const scoreVal = scoreResults?.[i]?.[1];
      const lastSeenAtMs = scoreVal !== null && scoreVal !== undefined ? Number(scoreVal) : null;
      if (!isRiderOnline(lastSeenAtMs, nowMs)) {
        continue;
      }
      onlineCandidates.push({
        riderId: candidateEntries[i].riderId,
        lat: candidateEntries[i].lat,
        lng: candidateEntries[i].lng,
        distanceKm: candidateEntries[i].distanceKm,
        lastSeenAtMs: lastSeenAtMs!,
      });
    }

    onlineCandidates.sort((a, b) => a.distanceKm - b.distanceKm);
    return onlineCandidates;
  }

  /**
   * Prunes riders who have been silent for more than the offline threshold from the GEO index.
   * Safe to run periodically from the background worker.
   */
  async pruneOfflineRiders(nowMs = Date.now()): Promise<number> {
    await ensureRedisConnected(redis);
    const cutoffMs = nowMs - env.RIDER_OFFLINE_THRESHOLD_SECONDS * 1000;
    const staleRiderIds = await redis.zrangebyscore(RIDERS_LAST_SEEN_KEY, '-inf', cutoffMs);
    if (staleRiderIds.length === 0) {
      return 0;
    }

    const pipeline = redis.pipeline();
    pipeline.zrem(RIDERS_GEO_KEY, ...staleRiderIds);
    pipeline.zrem(RIDERS_LAST_SEEN_KEY, ...staleRiderIds);
    await pipeline.exec();
    return staleRiderIds.length;
  }

  async addActiveOrderForRider(riderId: string, orderId: string): Promise<void> {
    await ensureRedisConnected(redis);
    await redis.sadd(riderActiveOrdersKey(riderId), orderId);
  }

  async removeActiveOrderForRider(riderId: string, orderId: string): Promise<void> {
    await ensureRedisConnected(redis);
    await redis.srem(riderActiveOrdersKey(riderId), orderId);
  }

  async getActiveOrdersForRider(riderId: string): Promise<string[]> {
    await ensureRedisConnected(redis);
    return redis.smembers(riderActiveOrdersKey(riderId));
  }

  /**
   * Reconciles Redis `riders:active_orders:<riderId>` sets against PostgreSQL active assignments.
   * PostgreSQL is always the source of truth.
   *
   * Safety against overwriting newer valid state:
   * - Adds missing active order IDs via idempotent SADD.
   * - Removes stale entries only after confirming via callback that the assignment is no longer ACTIVE.
   */
  async reconcileActiveOrdersFromDb(
    activeAssignments: Array<{ riderId: string; orderId: string }>,
    isStillActiveInDb: (riderId: string, orderId: string) => Promise<boolean>,
  ): Promise<{ restored: number; removed: number }> {
    await ensureRedisConnected(redis);

    const dbByRider = new Map<string, Set<string>>();
    for (const row of activeAssignments) {
      let set = dbByRider.get(row.riderId);
      if (!set) {
        set = new Set<string>();
        dbByRider.set(row.riderId, set);
      }
      set.add(row.orderId);
    }

    let restored = 0;
    let removed = 0;

    // 1. Restore any missing active order entries from PostgreSQL -> Redis.
    for (const [riderId, orderIds] of dbByRider.entries()) {
      const setKey = riderActiveOrdersKey(riderId);
      const added = await redis.sadd(setKey, ...Array.from(orderIds));
      restored += Number(added);
    }

    // 2. Scan existing Redis active-order keys and prune only confirmed stale members.
    let cursor = '0';
    do {
      const [nextCursor, keys] = await redis.scan(
        cursor,
        'MATCH',
        'riders:active_orders:*',
        'COUNT',
        200,
      );
      cursor = nextCursor;

      for (const setKey of keys) {
        const riderId = setKey.slice('riders:active_orders:'.length);
        if (!riderId) continue;
        const dbSet = dbByRider.get(riderId);
        const members = await redis.smembers(setKey);

        for (const orderId of members) {
          if (dbSet?.has(orderId)) continue;
          // Double-check DB before removing so an assignment committed mid-sweep is never dropped.
          const stillActive = await isStillActiveInDb(riderId, orderId);
          if (!stillActive) {
            const rem = await redis.srem(setKey, orderId);
            removed += Number(rem);
          }
        }
      }
    } while (cursor !== '0');

    return { restored, removed };
  }
}

export const riderLocationService = new RiderLocationService();
