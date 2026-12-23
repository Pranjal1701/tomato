import { prisma } from '../../config/prisma';
import { env } from '../../config/env';
import { haversineDistanceKm } from '../../common/geo';
import { classifyOrderDelay, DelayClassificationResult } from './delayClassifier';

export class AnalyticsService {
  async classifyOrderDelayById(orderId: string): Promise<DelayClassificationResult | null> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: {
          select: { lat: true, lng: true, avgPrepMinutes: true },
        },
        offers: {
          where: { status: 'EXPIRED' },
          select: { id: true },
        },
      },
    });

    if (!order) {
      return null;
    }

    const transitDistanceKm = haversineDistanceKm(
      { lat: order.restaurant.lat, lng: order.restaurant.lng },
      { lat: order.deliveryLat, lng: order.deliveryLng },
    );
    const expectedTransitMinutes = Math.max(
      1,
      Math.ceil((transitDistanceKm / env.RIDER_DEFAULT_SPEED_KMPH) * 60),
    );

    return classifyOrderDelay({
      status: order.status,
      paymentStatus: order.paymentStatus,
      dispatchStatus: order.dispatchStatus,
      placedAt: order.placedAt,
      acceptedAt: order.acceptedAt,
      readyAt: order.readyAt,
      pickedUpAt: order.pickedUpAt,
      deliveredAt: order.deliveredAt,
      restaurantAvgPrepMinutes: order.restaurant.avgPrepMinutes,
      expectedTransitMinutes,
      expiredOffersCount: order.offers.length,
      assignedRiderId: order.assignedRiderId,
    });
  }
}

export const analyticsService = new AnalyticsService();
