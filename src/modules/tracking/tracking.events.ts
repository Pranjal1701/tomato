import { OrderStatus } from '@prisma/client';
import { ensureRedisConnected, redisPub } from '../../config/redis';
import { logger } from '../../config/logger';

export type TrackingEventType =
  | 'snapshot'
  | 'order.status_changed'
  | 'assignment.created'
  | 'rider.location_updated'
  | 'eta.updated';

export interface TrackingEventPayload {
  eventId: string;
  eventType: TrackingEventType;
  orderId: string;
  orderStatus: OrderStatus;
  riderId: string | null;
  riderLocation: {
    lat: number;
    lng: number;
  } | null;
  etaMinutes: number | null;
  timestamp: string;
}

export function getOrderTrackingChannel(orderId: string): string {
  return `order:track:${orderId}`;
}

export async function publishTrackingEvent(event: TrackingEventPayload): Promise<void> {
  try {
    await ensureRedisConnected(redisPub);
    const channel = getOrderTrackingChannel(event.orderId);
    await redisPub.publish(channel, JSON.stringify(event));
  } catch (err) {
    // Log but do not roll back already-committed order state transitions
    logger.error({ err, orderId: event.orderId, eventType: event.eventType }, 'Failed to publish tracking event');
  }
}
