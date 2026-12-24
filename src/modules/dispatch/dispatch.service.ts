import crypto from 'crypto';
import { prisma } from '../../config/prisma';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { calculateEtaMinutes } from '../../common/geo';
import { ConflictError, ForbiddenError, NotFoundError } from '../../common/errors';
import { AuthUser } from '../../common/types';
import { riderLocationService } from '../riders/riders.location.service';
import { publishTrackingEvent } from '../tracking/tracking.events';
import { enqueueOfferExpiry, enqueueOrderDispatch } from './dispatch.queue';
import { evaluateBatchCompatibility } from './batching';
import { calculateSurgeMetrics, SurgeMetrics } from './surge';
import { AcceptOfferResult, DispatchOrderResult, ExpireOfferResult } from './dispatch.types';

/**
 * DISPATCH CONCURRENCY & LOCKING STRATEGY
 * =======================================
 * PostgreSQL is the single source of truth for all offers, assignments, and rider capacity.
 * Redis GEO is used ONLY to discover and distance-sort nearby online candidate riders.
 *
 * To eliminate race conditions AND prevent deadlocks, every critical transaction acquires
 * row-level locks (`SELECT ... FOR UPDATE`) in a STRICT GLOBAL HIERARCHY:
 *
 *   1. `orders` row         (FOR UPDATE)
 *   2. `riders` row         (FOR UPDATE)
 *   3. `delivery_offers`    (FOR UPDATE)
 *
 * Database-level partial unique indexes (in prisma/migrations/20261221000000_init/migration.sql)
 * provide a hard backstop even against bugs or rogue processes:
 *   - `delivery_assignments_one_active_per_order_idx`  UNIQUE (order_id) WHERE status = 'ACTIVE'
 *   - `delivery_offers_one_accepted_per_order_idx`     UNIQUE (order_id) WHERE status = 'ACCEPTED'
 *   - `delivery_offers_one_pending_per_order_idx`      UNIQUE (order_id) WHERE status = 'PENDING'
 *
 * Scenarios covered:
 *   - Two workers dispatching the same order: both lock the `orders` row; the second sees an
 *     existing PENDING offer or ACTIVE assignment and exits cleanly.
 *   - Rider accepting two offers simultaneously with capacity=1: both lock their respective
 *     `orders` rows, then both contend on the SAME `riders` row `FOR UPDATE`; the second
 *     waits for commit, recounts ACTIVE assignments inside PostgreSQL, sees count >= capacity,
 *     and fails with 409 RIDER_AT_CAPACITY.
 *   - Acceptance racing with offer expiry: both lock `orders` -> `riders` -> `delivery_offers`;
 *     the winner updates `delivery_offers.status` conditionally with
 *     `WHERE id = $offerId AND status = 'PENDING' AND expires_at > (NOW() AT TIME ZONE 'UTC')`
 *     (or `<= (NOW() AT TIME ZONE 'UTC')` for expiry). Because Prisma stores `DateTime` as
 *     UTC wall-clock values in PostgreSQL `TIMESTAMP(3)` (without time zone), comparing against
 *     `(NOW() AT TIME ZONE 'UTC')` keeps expiry checks exact regardless of DB session timezone.
 *     Only one transition can match `rowCount === 1`.
 */
export class DispatchService {
  /**
   * Attempts to create a single time-boxed DeliveryOffer for the nearest eligible rider
   * for an order in READY state. Safe against duplicate BullMQ jobs and concurrent workers.
   */
  async dispatchOrder(orderId: string, attempt = 1): Promise<DispatchOrderResult> {
    // 1. Load order metadata (restaurant coords) and previously tried/excluded riders.
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: {
          select: { lat: true, lng: true, avgPrepMinutes: true },
        },
        offers: {
          select: { id: true, riderId: true, status: true, expiresAt: true },
        },
        assignments: {
          where: { status: 'ACTIVE' },
          select: { id: true, riderId: true },
        },
      },
    });

    if (!order || order.status !== 'READY') {
      return { outcome: 'ORDER_NOT_DISPATCHABLE', orderId };
    }

    if (order.assignments.length > 0) {
      return {
        outcome: 'ALREADY_ASSIGNED',
        orderId,
        riderId: order.assignments[0].riderId,
      };
    }

    const now = new Date();
    const activePendingOffer = order.offers.find(
      (o) => o.status === 'PENDING' && o.expiresAt.getTime() > now.getTime(),
    );
    if (activePendingOffer) {
      return {
        outcome: 'ALREADY_OFFERED',
        orderId,
        offerId: activePendingOffer.id,
        riderId: activePendingOffer.riderId,
        expiresAt: activePendingOffer.expiresAt.toISOString(),
      };
    }

    // Riders who already rejected/expired an offer for this order are deprioritized first.
    const previouslyOfferedRiderIds = new Set(order.offers.map((o) => o.riderId));

    // Compute live surge metrics so search radius widens automatically during demand spikes.
    const surge = await this.getSurgeStatus({
      lat: order.restaurant.lat,
      lng: order.restaurant.lng,
    });

    // Discover nearby online riders via Redis GEO (surge-expanded initial radius, then max radius).
    const radii = [surge.effectiveSearchRadiusKm];
    if (env.DISPATCH_MAX_SEARCH_RADIUS_KM > surge.effectiveSearchRadiusKm) {
      radii.push(env.DISPATCH_MAX_SEARCH_RADIUS_KM);
    }

    let candidates: Awaited<ReturnType<typeof riderLocationService.findNearbyOnlineRiders>> = [];
    for (const radiusKm of radii) {
      const freshCandidates = await riderLocationService.findNearbyOnlineRiders(
        { lat: order.restaurant.lat, lng: order.restaurant.lng },
        radiusKm,
        { limit: 150, excludeRiderIds: previouslyOfferedRiderIds },
      );
      if (freshCandidates.length > 0) {
        candidates = freshCandidates;
        break;
      }
    }

    // If every nearby rider was already tried, allow retrying online riders as a fallback pass.
    if (candidates.length === 0 && previouslyOfferedRiderIds.size > 0) {
      candidates = await riderLocationService.findNearbyOnlineRiders(
        { lat: order.restaurant.lat, lng: order.restaurant.lng },
        env.DISPATCH_MAX_SEARCH_RADIUS_KM,
        { limit: 150 },
      );
    }

    if (candidates.length === 0) {
      await prisma.order.updateMany({
        where: { id: orderId, status: 'READY', dispatchStatus: { not: 'ASSIGNED' } },
        data: { dispatchStatus: 'EXHAUSTED' },
      });
      await this.scheduleRetryIfNeeded(orderId, attempt);
      return { outcome: 'NO_RIDERS_AVAILABLE', orderId };
    }

    // 2. Route batching: prioritize nearby riders already carrying 1 order on a matching corridor
    //    (still enforcing capacity & row locks inside PostgreSQL via tryCreateOfferForCandidate).
    const orderedCandidates = env.ENABLE_BATCH_DISPATCH
      ? await this.prioritizeBatchCandidates(candidates, {
          restaurantLocation: { lat: order.restaurant.lat, lng: order.restaurant.lng },
          deliveryLocation: { lat: order.deliveryLat, lng: order.deliveryLng },
        })
      : candidates;

    // 3. Walk prioritized candidates and try to atomically create an offer in PostgreSQL.
    for (const candidate of orderedCandidates) {
      const created = await this.tryCreateOfferForCandidate(
        orderId,
        candidate.riderId,
        candidate.distanceKm,
        attempt,
      );

      if (created.outcome === 'OFFER_CREATED') {
        await enqueueOfferExpiry(orderId, created.offerId!, env.DISPATCH_OFFER_TTL_SECONDS);
        logger.info(
          {
            orderId,
            offerId: created.offerId,
            riderId: candidate.riderId,
            distanceKm: candidate.distanceKm,
            attempt,
            surgeLevel: surge.level,
            surgeMultiplier: surge.surgeMultiplier,
            effectiveSearchRadiusKm: surge.effectiveSearchRadiusKm,
          },
          'Created delivery offer for nearest eligible rider',
        );
        return created;
      }

      if (
        created.outcome === 'ALREADY_ASSIGNED' ||
        created.outcome === 'ALREADY_OFFERED' ||
        created.outcome === 'ORDER_NOT_DISPATCHABLE'
      ) {
        return created;
      }
      // Otherwise candidate was ineligible (busy/offline/at capacity) — continue to next candidate!
    }

    await prisma.order.updateMany({
      where: { id: orderId, status: 'READY', dispatchStatus: { not: 'ASSIGNED' } },
      data: { dispatchStatus: 'EXHAUSTED' },
    });
    await this.scheduleRetryIfNeeded(orderId, attempt);
    return { outcome: 'NO_RIDERS_AVAILABLE', orderId };
  }

  private async scheduleRetryIfNeeded(orderId: string, attempt: number): Promise<void> {
    if (attempt < env.DISPATCH_MAX_ATTEMPTS) {
      const retryDelayMs = Math.min(2000 * attempt, 10000);
      await enqueueOrderDispatch(orderId, attempt + 1, retryDelayMs);
    }
  }

  private async tryCreateOfferForCandidate(
    orderId: string,
    riderId: string,
    distanceKm: number,
    attempt: number,
  ): Promise<DispatchOrderResult | { outcome: 'CANDIDATE_INELIGIBLE'; orderId: string }> {
    return prisma.$transaction(async (tx) => {
      // Lock 1: Order row
      const lockedOrders = await tx.$queryRaw<
        Array<{ id: string; status: string; assigned_rider_id: string | null }>
      >`
        SELECT id, status, assigned_rider_id
        FROM orders
        WHERE id = ${orderId}
        FOR UPDATE
      `;

      if (lockedOrders.length === 0 || lockedOrders[0].status !== 'READY') {
        return { outcome: 'ORDER_NOT_DISPATCHABLE', orderId };
      }

      const activeAssignments = await tx.$queryRaw<Array<{ id: string; rider_id: string }>>`
        SELECT id, rider_id
        FROM delivery_assignments
        WHERE order_id = ${orderId} AND status = 'ACTIVE'
        LIMIT 1
      `;
      if (activeAssignments.length > 0) {
        return {
          outcome: 'ALREADY_ASSIGNED',
          orderId,
          riderId: activeAssignments[0].rider_id,
        };
      }

      // Expire any stale pending offer on this order before checking active pending offers.
      await tx.$executeRaw`
        UPDATE delivery_offers
        SET status = 'EXPIRED',
            responded_at = (NOW() AT TIME ZONE 'UTC'),
            updated_at = (NOW() AT TIME ZONE 'UTC')
        WHERE order_id = ${orderId}
          AND status = 'PENDING'
          AND expires_at <= (NOW() AT TIME ZONE 'UTC')
      `;

      const existingPending = await tx.$queryRaw<
        Array<{ id: string; rider_id: string; expires_at: Date }>
      >`
        SELECT id, rider_id, expires_at
        FROM delivery_offers
        WHERE order_id = ${orderId}
          AND status = 'PENDING'
          AND expires_at > (NOW() AT TIME ZONE 'UTC')
        LIMIT 1
      `;
      if (existingPending.length > 0) {
        return {
          outcome: 'ALREADY_OFFERED',
          orderId,
          offerId: existingPending[0].id,
          riderId: existingPending[0].rider_id,
          expiresAt: existingPending[0].expires_at.toISOString(),
        };
      }

      // Lock 2: Rider row
      const lockedRiders = await tx.$queryRaw<
        Array<{ id: string; capacity: number; is_available: boolean }>
      >`
        SELECT id, capacity, is_available
        FROM riders
        WHERE id = ${riderId}
        FOR UPDATE
      `;
      if (lockedRiders.length === 0 || !lockedRiders[0].is_available) {
        return { outcome: 'CANDIDATE_INELIGIBLE', orderId };
      }

      const rider = lockedRiders[0];
      const activeCountRows = await tx.$queryRaw<Array<{ count: bigint }>>`
        SELECT COUNT(*)::bigint AS count
        FROM delivery_assignments
        WHERE rider_id = ${riderId} AND status = 'ACTIVE'
      `;
      const activeCount = Number(activeCountRows[0]?.count ?? 0);

      // Also count live unaccepted PENDING offers for this rider under the Rider row lock.
      // This prevents flooding the nearest rider with dozens of competing offers while
      // farther eligible riders sit idle, drastically reducing offer expiries and latency.
      const pendingOfferRows = await tx.$queryRaw<Array<{ count: bigint }>>`
        SELECT COUNT(*)::bigint AS count
        FROM delivery_offers
        WHERE rider_id = ${riderId}
          AND status = 'PENDING'
          AND expires_at > (NOW() AT TIME ZONE 'UTC')
      `;
      const pendingOfferCount = Number(pendingOfferRows[0]?.count ?? 0);

      if (activeCount + pendingOfferCount >= rider.capacity) {
        return { outcome: 'CANDIDATE_INELIGIBLE', orderId };
      }

      const now = new Date();
      const expiresAt = new Date(now.getTime() + env.DISPATCH_OFFER_TTL_SECONDS * 1000);

      const offer = await tx.deliveryOffer.create({
        data: {
          orderId,
          riderId,
          status: 'PENDING',
          distanceKm,
          attemptNumber: attempt,
          offeredAt: now,
          expiresAt,
        },
      });

      await tx.order.update({
        where: { id: orderId },
        data: { dispatchStatus: 'OFFERING' },
      });

      return {
        outcome: 'OFFER_CREATED',
        orderId,
        offerId: offer.id,
        riderId,
        distanceKm,
        expiresAt: offer.expiresAt.toISOString(),
      };
    });
  }

  /**
   * Atomically accepts a DeliveryOffer on behalf of a rider.
   * Strict lock hierarchy: Order -> Rider -> DeliveryOffer.
   */
  async acceptOffer(riderId: string, offerId: string, actor: AuthUser): Promise<AcceptOfferResult> {
    if (actor.role !== 'ADMIN' && (actor.role !== 'RIDER' || actor.riderId !== riderId)) {
      throw new ForbiddenError('You can only accept offers belonging to your rider account');
    }

    // Read offer once outside the lock to determine its orderId for canonical lock ordering.
    const offerLookup = await prisma.deliveryOffer.findUnique({
      where: { id: offerId },
      select: { id: true, orderId: true, riderId: true },
    });

    if (!offerLookup) {
      throw new NotFoundError('Delivery offer', 'OFFER_NOT_FOUND');
    }
    if (offerLookup.riderId !== riderId) {
      throw new ForbiddenError('This offer was not issued to your rider account', 'OFFER_NOT_OWNED');
    }

    const orderId = offerLookup.orderId;

    const txResult = await prisma.$transaction(async (tx) => {
      // Lock 1: Order row
      const lockedOrders = await tx.$queryRaw<
        Array<{
          id: string;
          status: string;
          restaurant_id: string;
          delivery_lat: number;
          delivery_lng: number;
        }>
      >`
        SELECT id, status, restaurant_id, delivery_lat, delivery_lng
        FROM orders
        WHERE id = ${orderId}
        FOR UPDATE
      `;

      if (lockedOrders.length === 0) {
        throw new NotFoundError('Order', 'ORDER_NOT_FOUND');
      }
      const orderRow = lockedOrders[0];
      if (orderRow.status !== 'READY') {
        throw new ConflictError(
          'ORDER_NOT_READY',
          `Order is no longer available for acceptance (status: ${orderRow.status})`,
        );
      }

      // Lock 2: Rider row (serializes concurrent accepts by the same rider)
      const lockedRiders = await tx.$queryRaw<
        Array<{ id: string; capacity: number; is_available: boolean }>
      >`
        SELECT id, capacity, is_available
        FROM riders
        WHERE id = ${riderId}
        FOR UPDATE
      `;
      if (lockedRiders.length === 0 || !lockedRiders[0].is_available) {
        throw new ConflictError('RIDER_UNAVAILABLE', 'Rider is currently unavailable');
      }
      const riderRow = lockedRiders[0];

      // Lock 3: DeliveryOffer row
      const lockedOffers = await tx.$queryRaw<
        Array<{ id: string; status: string; rider_id: string; expires_at: Date }>
      >`
        SELECT id, status, rider_id, expires_at
        FROM delivery_offers
        WHERE id = ${offerId}
        FOR UPDATE
      `;
      if (lockedOffers.length === 0) {
        throw new NotFoundError('Delivery offer', 'OFFER_NOT_FOUND');
      }
      const offerRow = lockedOffers[0];
      if (offerRow.rider_id !== riderId) {
        throw new ForbiddenError('This offer does not belong to the specified rider');
      }

      // Check existing active assignment for order (defense in depth alongside partial unique index)
      const existingAssignments = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM delivery_assignments
        WHERE order_id = ${orderId} AND status = 'ACTIVE'
        LIMIT 1
      `;
      if (existingAssignments.length > 0) {
        throw new ConflictError('ORDER_ALREADY_ASSIGNED', 'Order already has an active rider assignment');
      }

      // Check offer status & expiry against PostgreSQL UTC clock (matches Prisma TIMESTAMP(3) UTC semantics)
      const dbClockRows = await tx.$queryRaw<Array<{ now: Date }>>`
        SELECT (NOW() AT TIME ZONE 'UTC') AS now
      `;
      const dbNow = dbClockRows[0].now;

      if (offerRow.status !== 'PENDING') {
        throw new ConflictError(
          offerRow.status === 'EXPIRED' ? 'OFFER_EXPIRED' : 'OFFER_NOT_PENDING',
          `Offer cannot be accepted in status ${offerRow.status}`,
        );
      }

      if (offerRow.expires_at.getTime() <= dbNow.getTime()) {
        // Persist expiry state lazily
        await tx.$executeRaw`
          UPDATE delivery_offers
          SET status = 'EXPIRED',
              responded_at = (NOW() AT TIME ZONE 'UTC'),
              updated_at = (NOW() AT TIME ZONE 'UTC')
          WHERE id = ${offerId} AND status = 'PENDING'
        `;
        throw new ConflictError('OFFER_EXPIRED', 'Delivery offer has expired');
      }

      // Enforce rider capacity strictly inside PostgreSQL under the Rider row lock
      const activeCountRows = await tx.$queryRaw<Array<{ count: bigint }>>`
        SELECT COUNT(*)::bigint AS count
        FROM delivery_assignments
        WHERE rider_id = ${riderId} AND status = 'ACTIVE'
      `;
      const activeCount = Number(activeCountRows[0]?.count ?? 0);
      if (activeCount >= riderRow.capacity) {
        throw new ConflictError(
          'RIDER_AT_CAPACITY',
          `Rider has reached maximum delivery capacity (${riderRow.capacity})`,
        );
      }

      // Conditional UPDATE guarantees atomicity against concurrent expiry
      const updatedRows = await tx.$executeRaw`
        UPDATE delivery_offers
        SET status = 'ACCEPTED',
            responded_at = (NOW() AT TIME ZONE 'UTC'),
            updated_at = (NOW() AT TIME ZONE 'UTC')
        WHERE id = ${offerId}
          AND rider_id = ${riderId}
          AND status = 'PENDING'
          AND expires_at > (NOW() AT TIME ZONE 'UTC')
      `;

      if (updatedRows !== 1) {
        throw new ConflictError('OFFER_EXPIRED', 'Delivery offer is no longer pending or has expired');
      }

      // Cancel any other pending offers for the same order
      await tx.$executeRaw`
        UPDATE delivery_offers
        SET status = 'CANCELLED',
            responded_at = (NOW() AT TIME ZONE 'UTC'),
            updated_at = (NOW() AT TIME ZONE 'UTC')
        WHERE order_id = ${orderId} AND id <> ${offerId} AND status = 'PENDING'
      `;

      // Create the authoritative active assignment (guarded by partial unique index)
      const assignment = await tx.deliveryAssignment.create({
        data: {
          orderId,
          riderId,
          offerId,
          status: 'ACTIVE',
          assignedAt: dbNow,
        },
      });

      await tx.order.update({
        where: { id: orderId },
        data: {
          assignedRiderId: riderId,
          dispatchStatus: 'ASSIGNED',
          version: { increment: 1 },
        },
      });

      const restaurant = await tx.restaurant.findUnique({
        where: { id: orderRow.restaurant_id },
        select: { lat: true, lng: true, avgPrepMinutes: true },
      });

      return {
        assignment,
        orderRow,
        restaurant,
      };
    });

    // Post-commit side effects: cache active order for SSE fanout + publish realtime event
    await riderLocationService.addActiveOrderForRider(riderId, orderId);

    const riderLoc = await riderLocationService.getLatestLocation(riderId);
    const etaMinutes = txResult.restaurant
      ? calculateEtaMinutes({
          orderStatus: 'READY',
          riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
          restaurantLocation: {
            lat: txResult.restaurant.lat,
            lng: txResult.restaurant.lng,
          },
          deliveryLocation: {
            lat: txResult.orderRow.delivery_lat,
            lng: txResult.orderRow.delivery_lng,
          },
          speedKmph: env.RIDER_DEFAULT_SPEED_KMPH,
          pickupOverheadMinutes: env.DISPATCH_PICKUP_OVERHEAD_MINUTES,
          restaurantAvgPrepMinutes: txResult.restaurant.avgPrepMinutes,
        })
      : null;

    await publishTrackingEvent({
      eventId: crypto.randomUUID(),
      eventType: 'assignment.created',
      orderId,
      orderStatus: 'READY',
      riderId,
      riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
      etaMinutes,
      timestamp: txResult.assignment.assignedAt.toISOString(),
    });

    return {
      assignmentId: txResult.assignment.id,
      offerId,
      orderId,
      riderId,
      status: 'ACTIVE',
      assignedAt: txResult.assignment.assignedAt.toISOString(),
    };
  }

  /**
   * Atomically expires a timed-out PENDING offer and triggers the next dispatch attempt.
   * Safe against racing with rider acceptance thanks to identical lock hierarchy.
   */
  async expireOffer(orderId: string, offerId: string): Promise<ExpireOfferResult> {
    const result = await prisma.$transaction(async (tx) => {
      // Lock 1: Order row
      const lockedOrders = await tx.$queryRaw<Array<{ id: string; status: string }>>`
        SELECT id, status FROM orders WHERE id = ${orderId} FOR UPDATE
      `;
      if (lockedOrders.length === 0) {
        return { outcome: 'NOT_FOUND' as const, orderId, offerId, nextAttempt: null };
      }

      // Lock 2: Look up rider id for offer then lock Rider row
      const offerMeta = await tx.deliveryOffer.findUnique({
        where: { id: offerId },
        select: { riderId: true, attemptNumber: true },
      });
      if (!offerMeta) {
        return { outcome: 'NOT_FOUND' as const, orderId, offerId, nextAttempt: null };
      }

      await tx.$queryRaw`
        SELECT id FROM riders WHERE id = ${offerMeta.riderId} FOR UPDATE
      `;

      // Lock 3: DeliveryOffer row
      const lockedOffers = await tx.$queryRaw<
        Array<{ id: string; status: string; expires_at: Date }>
      >`
        SELECT id, status, expires_at FROM delivery_offers WHERE id = ${offerId} FOR UPDATE
      `;
      if (lockedOffers.length === 0) {
        return { outcome: 'NOT_FOUND' as const, orderId, offerId, nextAttempt: null };
      }
      const offerRow = lockedOffers[0];
      if (offerRow.status !== 'PENDING') {
        return { outcome: 'SKIPPED_NOT_PENDING' as const, orderId, offerId, nextAttempt: null };
      }

      const updated = await tx.$executeRaw`
        UPDATE delivery_offers
        SET status = 'EXPIRED',
            responded_at = (NOW() AT TIME ZONE 'UTC'),
            updated_at = (NOW() AT TIME ZONE 'UTC')
        WHERE id = ${offerId}
          AND status = 'PENDING'
          AND expires_at <= (NOW() AT TIME ZONE 'UTC')
      `;
      if (updated !== 1) {
        return { outcome: 'SKIPPED_NOT_YET_EXPIRED' as const, orderId, offerId, nextAttempt: null };
      }

      return {
        outcome: 'EXPIRED' as const,
        orderId,
        offerId,
        nextAttempt:
          lockedOrders[0].status === 'READY' ? offerMeta.attemptNumber + 1 : null,
      };
    });

    if (result.outcome === 'EXPIRED' && result.nextAttempt !== null) {
      await enqueueOrderDispatch(orderId, result.nextAttempt, 0);
    }

    return {
      outcome: result.outcome,
      orderId: result.orderId,
      offerId: result.offerId,
    };
  }

  /**
   * Recovery sweep executed periodically by the worker process:
   * - Expires any PENDING offers past `expires_at` (in case a delayed job was lost on crash).
   * - Re-enqueues dispatch for any READY orders without an active assignment or pending offer.
   */
  async runRecoverySweep(): Promise<{ expiredOffers: number; reQueuedOrders: number }> {
    const overdueOffers = await prisma.deliveryOffer.findMany({
      where: {
        status: 'PENDING',
        expiresAt: {
          lte: new Date(),
        },
      },
      select: { id: true, orderId: true },
      take: 100,
    });

    let expiredOffers = 0;
    for (const offer of overdueOffers) {
      const res = await this.expireOffer(offer.orderId, offer.id);
      if (res.outcome === 'EXPIRED') expiredOffers++;
    }

    const stuckOrders = await prisma.$queryRaw<Array<{ id: string; max_attempt: number }>>`
      SELECT o.id, COALESCE(MAX(doff.attempt_number), 0)::int AS max_attempt
      FROM orders o
      LEFT JOIN delivery_assignments da
        ON da.order_id = o.id AND da.status = 'ACTIVE'
      LEFT JOIN delivery_offers doff
        ON doff.order_id = o.id
      WHERE o.status = 'READY'
        AND da.id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM delivery_offers p
          WHERE p.order_id = o.id
            AND p.status = 'PENDING'
            AND p.expires_at > (NOW() AT TIME ZONE 'UTC')
        )
      GROUP BY o.id
      LIMIT 50
    `;

    let reQueuedOrders = 0;
    for (const row of stuckOrders) {
      try {
        await enqueueOrderDispatch(row.id, row.max_attempt + 1, 0);
        reQueuedOrders++;
      } catch (err) {
        logger.error({ err, orderId: row.id }, 'Failed to re-enqueue stuck READY order');
      }
    }

    return { expiredOffers, reQueuedOrders };
  }

  /**
   * Rebuilds/reconciles Redis `riders:active_orders:<riderId>` cache from PostgreSQL.
   * Ensures SSE rider location fan-out resumes even if the API crashed right after DB commit
   * and before updating Redis.
   */
  async reconcileActiveOrderCache(): Promise<{ restored: number; removed: number }> {
    const activeAssignments = await prisma.deliveryAssignment.findMany({
      where: { status: 'ACTIVE' },
      select: { riderId: true, orderId: true },
    });

    return riderLocationService.reconcileActiveOrdersFromDb(
      activeAssignments,
      async (riderId, orderId) => {
        const existing = await prisma.deliveryAssignment.findFirst({
          where: { riderId, orderId, status: 'ACTIVE' },
          select: { id: true },
        });
        return existing !== null;
      },
    );
  }

  /**
   * Computes live surge metrics from unassigned READY orders vs. nearby online riders.
   */
  async getSurgeStatus(center: { lat: number; lng: number }): Promise<SurgeMetrics> {
    const [pendingReadyOrders, nearbyRiders] = await Promise.all([
      prisma.order.count({
        where: {
          status: 'READY',
          assignedRiderId: null,
        },
      }),
      riderLocationService.findNearbyOnlineRiders(center, env.DISPATCH_SEARCH_RADIUS_KM, {
        limit: 500,
      }),
    ]);

    return calculateSurgeMetrics({
      pendingReadyOrders,
      availableOnlineRiders: nearbyRiders.length,
      baseSearchRadiusKm: env.DISPATCH_SEARCH_RADIUS_KM,
      maxSearchRadiusKm: env.DISPATCH_MAX_SEARCH_RADIUS_KM,
    });
  }

  /**
   * Prioritizes online riders who currently carry exactly 1 active order on a compatible
   * pickup/dropoff corridor (and still have spare capacity) ahead of unbatched riders,
   * while keeping all distance-sorted fallback riders afterward.
   */
  private async prioritizeBatchCandidates<
    T extends { riderId: string; distanceKm: number },
  >(
    candidates: T[],
    newOrder: {
      restaurantLocation: { lat: number; lng: number };
      deliveryLocation: { lat: number; lng: number };
    },
  ): Promise<T[]> {
    if (candidates.length === 0) return candidates;

    const riderIds = candidates.map((c) => c.riderId);
    const activeAssignments = await prisma.deliveryAssignment.findMany({
      where: {
        riderId: { in: riderIds },
        status: 'ACTIVE',
      },
      include: {
        rider: { select: { capacity: true } },
        order: {
          select: {
            deliveryLat: true,
            deliveryLng: true,
            restaurant: { select: { lat: true, lng: true } },
          },
        },
      },
    });

    const byRider = new Map<string, typeof activeAssignments>();
    for (const a of activeAssignments) {
      const list = byRider.get(a.riderId) ?? [];
      list.push(a);
      byRider.set(a.riderId, list);
    }

    const batched: Array<{ candidate: T; corridorScore: number }> = [];
    const standard: T[] = [];

    for (const candidate of candidates) {
      const assignments = byRider.get(candidate.riderId);
      if (assignments && assignments.length === 1 && assignments[0].rider.capacity >= 2) {
        const compat = evaluateBatchCompatibility({
          existingOrder: {
            restaurantLocation: {
              lat: assignments[0].order.restaurant.lat,
              lng: assignments[0].order.restaurant.lng,
            },
            deliveryLocation: {
              lat: assignments[0].order.deliveryLat,
              lng: assignments[0].order.deliveryLng,
            },
          },
          newOrder,
          maxPickupDistanceKm: env.DISPATCH_BATCH_MAX_PICKUP_KM,
          maxDropoffDistanceKm: env.DISPATCH_BATCH_MAX_DROPOFF_KM,
        });
        if (compat.eligible) {
          batched.push({ candidate, corridorScore: compat.corridorScore });
          continue;
        }
      }
      standard.push(candidate);
    }

    batched.sort((a, b) => a.corridorScore - b.corridorScore);
    return [...batched.map((b) => b.candidate), ...standard];
  }
}

export const dispatchService = new DispatchService();
