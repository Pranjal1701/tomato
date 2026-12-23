import crypto from 'crypto';
import { env } from '../../config/env';
import { calculateEtaMinutes } from '../../common/geo';
import { ForbiddenError, NotFoundError } from '../../common/errors';
import { AuthUser } from '../../common/types';
import { publishTrackingEvent } from '../tracking/tracking.events';
import { riderLocationService } from './riders.location.service';
import { ridersRepository } from './riders.repository';

export class RidersService {
  async updateRiderLocation(riderId: string, lat: number, lng: number, actor: AuthUser) {
    if (actor.role === 'CUSTOMER') {
      throw new ForbiddenError('Customers are not allowed to update rider locations', 'FORBIDDEN');
    }
    if (actor.role === 'RIDER' && actor.riderId !== riderId) {
      throw new ForbiddenError('Riders can only update their own location', 'NOT_RIDER_OWNER');
    }
    if (actor.role === 'RESTAURANT') {
      throw new ForbiddenError('Restaurants are not allowed to update rider locations', 'FORBIDDEN');
    }

    const snapshot = await riderLocationService.updateLocation(riderId, lat, lng);

    // Fan out realtime SSE updates for any active orders assigned to this rider.
    // Reads active order IDs from a Redis set to avoid hitting PostgreSQL on every 5s ping.
    const activeOrderIds = await riderLocationService.getActiveOrdersForRider(riderId);
    if (activeOrderIds.length > 0) {
      const activeAssignments = await ridersRepository.findActiveAssignedOrders(riderId);
      const nowIso = new Date(snapshot.lastSeenAtMs).toISOString();

      await Promise.all(
        activeAssignments.map(async (assignment) => {
          const order = assignment.order;
          const etaMinutes = calculateEtaMinutes({
            orderStatus: order.status,
            riderLocation: { lat, lng },
            restaurantLocation: {
              lat: order.restaurant.lat,
              lng: order.restaurant.lng,
            },
            deliveryLocation: {
              lat: order.deliveryLat,
              lng: order.deliveryLng,
            },
            speedKmph: env.RIDER_DEFAULT_SPEED_KMPH,
            pickupOverheadMinutes: env.DISPATCH_PICKUP_OVERHEAD_MINUTES,
            restaurantAvgPrepMinutes: order.restaurant.avgPrepMinutes,
          });

          await publishTrackingEvent({
            eventId: crypto.randomUUID(),
            eventType: 'rider.location_updated',
            orderId: order.id,
            orderStatus: order.status,
            riderId,
            riderLocation: { lat, lng },
            etaMinutes,
            timestamp: nowIso,
          });
        }),
      );
    }

    return {
      riderId: snapshot.riderId,
      lat: snapshot.lat,
      lng: snapshot.lng,
      isOnline: snapshot.isOnline,
      lastSeenAt: new Date(snapshot.lastSeenAtMs).toISOString(),
    };
  }

  /**
   * Returns active pending offers in the exact required format:
   * { offers: [{ offer_id, order_id }] }
   */
  async getRiderOffers(riderId: string, actor: AuthUser) {
    if (actor.role !== 'ADMIN' && (actor.role !== 'RIDER' || actor.riderId !== riderId)) {
      throw new ForbiddenError('Only the authenticated rider can access their own offers');
    }

    const rider = await ridersRepository.findById(riderId);
    if (!rider) {
      throw new NotFoundError('Rider');
    }

    const offers = await ridersRepository.findPendingOffersForRider(riderId);
    return {
      offers: offers.map((offer) => ({
        offer_id: offer.id,
        order_id: offer.orderId,
      })),
    };
  }
}

export const ridersService = new RidersService();
