import crypto from 'crypto';
import { Response } from 'express';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { prisma } from '../../config/prisma';
import { createRedisSubscriber } from '../../config/redis';
import { calculateEtaMinutes } from '../../common/geo';
import { ForbiddenError, NotFoundError } from '../../common/errors';
import { AuthUser } from '../../common/types';
import { riderLocationService } from '../riders/riders.location.service';
import { getOrderTrackingChannel, TrackingEventPayload } from './tracking.events';

function writeSseEvent(res: Response, eventName: string, data: unknown, id?: string): void {
  if (res.writableEnded) return;
  if (id) {
    res.write(`id: ${id}\n`);
  }
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

export class TrackingService {
  async authorizeAndBuildSnapshot(orderId: string, actor: AuthUser): Promise<TrackingEventPayload> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: {
          select: { lat: true, lng: true, avgPrepMinutes: true },
        },
      },
    });

    if (!order) {
      throw new NotFoundError('Order', 'ORDER_NOT_FOUND');
    }

    const isOwnerCustomer =
      actor.role === 'CUSTOMER' &&
      actor.customerId !== undefined &&
      actor.customerId === order.customerId;
    const isAssignedRider =
      actor.role === 'RIDER' &&
      actor.riderId !== undefined &&
      actor.riderId === order.assignedRiderId;
    const isAdmin = actor.role === 'ADMIN';

    if (!isOwnerCustomer && !isAssignedRider && !isAdmin) {
      throw new ForbiddenError(
        'Only the owning customer, assigned rider, or an admin may track this order',
      );
    }

    const riderLoc = order.assignedRiderId
      ? await riderLocationService.getLatestLocation(order.assignedRiderId)
      : null;

    const etaMinutes = calculateEtaMinutes({
      orderStatus: order.status,
      riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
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

    return {
      eventId: crypto.randomUUID(),
      eventType: 'snapshot',
      orderId: order.id,
      orderStatus: order.status,
      riderId: order.assignedRiderId,
      riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
      etaMinutes,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Opens a Server-Sent Events (SSE) stream backed by Redis Pub/Sub.
   * Subscribes BEFORE reading/sending the snapshot so events published during connect
   * are never dropped. Supports reconnect (`Last-Event-ID` + `retry: 3000`), heartbeats,
   * and guaranteed Redis subscriber cleanup on disconnect.
   */
  async streamOrderTracking(
    orderId: string,
    actor: AuthUser,
    res: Response,
    onCloseRegister: (cleanup: () => void) => void,
    lastEventId?: string,
  ): Promise<void> {
    // 1. Authorize immediately before opening SSE headers or allocating a Redis subscriber.
    await this.authorizeAndBuildSnapshot(orderId, actor);

    const subscriber = createRedisSubscriber(`order-${orderId.slice(0, 8)}`);
    const channel = getOrderTrackingChannel(orderId);
    let cleanedUp = false;
    let heartbeatTimer: NodeJS.Timeout | null = null;
    const bufferedMessages: TrackingEventPayload[] = [];
    let snapshotSent = false;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      subscriber
        .unsubscribe(channel)
        .catch(() => undefined)
        .finally(() => {
          subscriber.quit().catch(() => {
            subscriber.disconnect();
          });
        });
      if (!res.writableEnded) {
        res.end();
      }
      logger.debug({ orderId }, 'Closed SSE tracking stream');
    };

    onCloseRegister(cleanup);

    subscriber.on('message', (_ch, rawMessage) => {
      if (cleanedUp) return;
      try {
        const event = JSON.parse(rawMessage) as TrackingEventPayload;
        if (!snapshotSent) {
          bufferedMessages.push(event);
          return;
        }
        writeSseEvent(res, 'tracking', event, event.eventId);
      } catch (err) {
        logger.warn({ err, orderId }, 'Failed to parse tracking event message');
      }
    });

    try {
      await subscriber.connect();
      if (cleanedUp) return;
      await subscriber.subscribe(channel);
      if (cleanedUp) return;
    } catch (err) {
      cleanup();
      if (!res.headersSent) {
        throw err;
      }
      return;
    }

    // 2. Read fresh snapshot AFTER subscription is active so no updates fall in the gap.
    const snapshot = await this.authorizeAndBuildSnapshot(orderId, actor);
    if (cleanedUp) return;

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    // Inform EventSource clients how fast to reconnect on network drops.
    res.write('retry: 3000\n\n');

    // Emit current authoritative state immediately (also serves reconnect catch-up).
    writeSseEvent(
      res,
      'tracking',
      {
        ...snapshot,
        reconnectedFromEventId: lastEventId ?? null,
      },
      snapshot.eventId,
    );

    // Flush any events received while reading the snapshot.
    snapshotSent = true;
    for (const queued of bufferedMessages) {
      writeSseEvent(res, 'tracking', queued, queued.eventId);
    }
    bufferedMessages.length = 0;

    heartbeatTimer = setInterval(() => {
      if (cleanedUp) return;
      writeSseEvent(res, 'heartbeat', {
        orderId,
        timestamp: new Date().toISOString(),
      });
    }, env.SSE_HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref();
  }
}

export const trackingService = new TrackingService();
