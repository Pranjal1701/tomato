import crypto from 'crypto';
import { OrderStatus, Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { calculateEtaMinutes } from '../../common/geo';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../common/errors';
import { AuthUser } from '../../common/types';
import { enqueueOrderDispatch } from '../dispatch/dispatch.queue';
import { riderLocationService } from '../riders/riders.location.service';
import { publishTrackingEvent } from '../tracking/tracking.events';
import { assertCanTransition, getTimestampFieldForStatus } from './orderStateMachine';
import { ordersRepository } from './orders.repository';
import { CreateOrderInput, UpdateOrderStatusInput } from './orders.schema';

function computeCanonicalRequestHash(restaurantId: string, input: CreateOrderInput): string {
  const normalizedItems = [...input.items]
    .map((item) => ({ menuItemId: item.menuItemId, quantity: item.quantity }))
    .sort((a, b) => a.menuItemId.localeCompare(b.menuItemId));

  const canonical = {
    restaurantId,
    items: normalizedItems,
    deliveryAddress: input.deliveryAddress ?? null,
    deliveryLat: input.deliveryLat ?? null,
    deliveryLng: input.deliveryLng ?? null,
    notes: input.notes ?? null,
  };

  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export class OrdersService {
  async createOrder(input: CreateOrderInput, idempotencyKey: string, actor: AuthUser) {
    if (actor.role !== 'CUSTOMER' || !actor.customerId) {
      throw new ForbiddenError('Only authenticated customers can place orders', 'INSUFFICIENT_ROLE');
    }

    const trimmedKey = idempotencyKey.trim();
    if (!trimmedKey || trimmedKey.length > 255) {
      throw new BadRequestError(
        'MISSING_IDEMPOTENCY_KEY',
        'A valid Idempotency-Key header is required',
      );
    }

    const customerId = actor.customerId;
    const requestHash = computeCanonicalRequestHash(input.restaurantId, input);

    // Fast-path idempotency check before acquiring transaction resources
    const existingRecord = await ordersRepository.findIdempotencyRecord(customerId, trimmedKey);
    if (existingRecord) {
      if (existingRecord.requestHash !== requestHash) {
        throw new ConflictError(
          'IDEMPOTENCY_KEY_CONFLICT',
          'Idempotency-Key has already been used with a different request payload',
        );
      }
      return {
        statusCode: existingRecord.statusCode,
        body: existingRecord.responseBody as Record<string, unknown>,
        replayed: true,
      };
    }

    try {
      const txOutcome = await prisma.$transaction(async (tx) => {
        const customer = await tx.customer.findUnique({ where: { id: customerId } });
        if (!customer) {
          throw new NotFoundError('Customer');
        }

        const restaurant = await tx.restaurant.findUnique({
          where: { id: input.restaurantId },
        });
        if (!restaurant) {
          throw new NotFoundError('Restaurant');
        }
        if (!restaurant.isOpen) {
          throw new ConflictError('RESTAURANT_CLOSED', 'Restaurant is currently closed');
        }

        // Combine quantities if the client passed duplicate menuItemIds
        const qtyByMenuItem = new Map<string, number>();
        for (const item of input.items) {
          qtyByMenuItem.set(item.menuItemId, (qtyByMenuItem.get(item.menuItemId) ?? 0) + item.quantity);
        }

        const menuItemIds = Array.from(qtyByMenuItem.keys());
        const menuItems = await tx.menuItem.findMany({
          where: {
            id: { in: menuItemIds },
            restaurantId: restaurant.id,
          },
        });

        if (menuItems.length !== menuItemIds.length) {
          throw new BadRequestError(
            'INVALID_MENU_ITEMS',
            'One or more requested menu items do not belong to this restaurant',
          );
        }

        let subtotalCents = 0;
        const orderItemsData: Array<{
          menuItemId: string;
          name: string;
          unitPrice: Prisma.Decimal;
          quantity: number;
          lineTotal: Prisma.Decimal;
        }> = [];

        for (const menuItem of menuItems) {
          if (!menuItem.isAvailable) {
            throw new ConflictError(
              'ITEM_UNAVAILABLE',
              `Menu item '${menuItem.name}' is currently unavailable`,
            );
          }
          const quantity = qtyByMenuItem.get(menuItem.id)!;
          const unitPriceCents = Math.round(Number(menuItem.price) * 100);
          const lineTotalCents = unitPriceCents * quantity;
          subtotalCents += lineTotalCents;

          orderItemsData.push({
            menuItemId: menuItem.id,
            name: menuItem.name,
            unitPrice: menuItem.price,
            quantity,
            lineTotal: new Prisma.Decimal((lineTotalCents / 100).toFixed(2)),
          });
        }

        // Server computes authoritative totals — client-supplied total is always ignored.
        const deliveryFeeCents = 0;
        const totalCents = subtotalCents + deliveryFeeCents;
        const subtotal = new Prisma.Decimal((subtotalCents / 100).toFixed(2));
        const deliveryFee = new Prisma.Decimal((deliveryFeeCents / 100).toFixed(2));
        const total = new Prisma.Decimal((totalCents / 100).toFixed(2));

        const deliveryAddress =
          input.deliveryAddress ?? customer.defaultAddress ?? restaurant.address;
        const deliveryLat = input.deliveryLat ?? customer.defaultLat ?? restaurant.lat;
        const deliveryLng = input.deliveryLng ?? customer.defaultLng ?? restaurant.lng;

        const order = await tx.order.create({
          data: {
            customerId,
            restaurantId: restaurant.id,
            status: 'PLACED',
            paymentStatus: 'PENDING',
            dispatchStatus: 'IDLE',
            subtotal,
            deliveryFee,
            total,
            deliveryAddress,
            deliveryLat,
            deliveryLng,
            notes: input.notes,
            items: {
              create: orderItemsData,
            },
            payments: {
              create: {
                amount: total,
                currency: 'INR',
                status: 'PENDING',
              },
            },
            statusHistory: {
              create: {
                fromStatus: null,
                toStatus: 'PLACED',
                changedByUserId: actor.userId,
                changedByRole: actor.role,
                reason: 'Order placed by customer',
              },
            },
          },
          include: {
            items: true,
          },
        });

        const responseBody = {
          id: order.id,
          status: order.status,
          total: Number(order.total),
          subtotal: Number(order.subtotal),
          deliveryFee: Number(order.deliveryFee),
          paymentStatus: order.paymentStatus,
          restaurantId: order.restaurantId,
          customerId: order.customerId,
          deliveryAddress: order.deliveryAddress,
          deliveryLat: order.deliveryLat,
          deliveryLng: order.deliveryLng,
          items: order.items.map((i) => ({
            id: i.id,
            menuItemId: i.menuItemId,
            name: i.name,
            unitPrice: Number(i.unitPrice),
            quantity: i.quantity,
            lineTotal: Number(i.lineTotal),
          })),
          createdAt: order.createdAt.toISOString(),
        };

        const expiresAt = new Date(
          Date.now() + env.IDEMPOTENCY_RETENTION_HOURS * 3600 * 1000,
        );
        await tx.idempotencyRecord.create({
          data: {
            customerId,
            key: trimmedKey,
            requestHash,
            orderId: order.id,
            statusCode: 201,
            responseBody: responseBody as unknown as Prisma.InputJsonValue,
            expiresAt,
          },
        });

        return {
          statusCode: 201,
          body: responseBody,
          replayed: false,
        };
      });

      return txOutcome;
    } catch (err) {
      // Handle race where two concurrent requests arrive with the exact same Idempotency-Key.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const record = await ordersRepository.findIdempotencyRecord(customerId, trimmedKey);
        if (record) {
          if (record.requestHash !== requestHash) {
            throw new ConflictError(
              'IDEMPOTENCY_KEY_CONFLICT',
              'Idempotency-Key has already been used with a different request payload',
            );
          }
          return {
            statusCode: record.statusCode,
            body: record.responseBody as Record<string, unknown>,
            replayed: true,
          };
        }
      }
      throw err;
    }
  }

  async updateOrderStatus(orderId: string, input: UpdateOrderStatusInput, actor: AuthUser) {
    const targetStatus = input.status as OrderStatus;

    const txResult = await prisma.$transaction(async (tx) => {
      // Lock the order row so concurrent state transitions are strictly serialized.
      const lockedOrders = await tx.$queryRaw<
        Array<{
          id: string;
          status: OrderStatus;
          payment_status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'REFUNDED';
          customer_id: string;
          restaurant_id: string;
          assigned_rider_id: string | null;
          delivery_lat: number;
          delivery_lng: number;
          version: number;
        }>
      >`
        SELECT id, status, payment_status, customer_id, restaurant_id,
               assigned_rider_id, delivery_lat, delivery_lng, version
        FROM orders
        WHERE id = ${orderId}
        FOR UPDATE
      `;

      if (lockedOrders.length === 0) {
        throw new NotFoundError('Order', 'ORDER_NOT_FOUND');
      }

      const order = lockedOrders[0];

      assertCanTransition({
        fromStatus: order.status,
        toStatus: targetStatus,
        actorRole: actor.role,
        paymentStatus: order.payment_status,
        isRestaurantOwner: actor.role === 'RESTAURANT' && actor.restaurantId === order.restaurant_id,
        isAssignedRider:
          actor.role === 'RIDER' &&
          actor.riderId !== undefined &&
          actor.riderId === order.assigned_rider_id,
        isOrderCustomer: actor.role === 'CUSTOMER' && actor.customerId === order.customer_id,
      });

      const now = new Date();
      const timestampField = getTimestampFieldForStatus(targetStatus);
      const updateData: Prisma.OrderUpdateInput = {
        status: targetStatus,
        version: { increment: 1 },
      };

      if (timestampField) {
        updateData[timestampField] = now;
      }
      if (targetStatus === 'READY') {
        updateData.dispatchStatus = 'QUEUED';
      }

      const updatedOrder = await tx.order.update({
        where: { id: orderId },
        data: updateData,
      });

      await tx.orderStatusHistory.create({
        data: {
          orderId,
          fromStatus: order.status,
          toStatus: targetStatus,
          changedByUserId: actor.userId,
          changedByRole: actor.role,
          reason: input.reason ?? null,
        },
      });

      // Release rider capacity atomically when order reaches terminal state.
      if (targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') {
        await tx.deliveryAssignment.updateMany({
          where: {
            orderId,
            status: 'ACTIVE',
          },
          data: {
            status: targetStatus === 'DELIVERED' ? 'COMPLETED' : 'CANCELLED',
            ...(targetStatus === 'DELIVERED' ? { completedAt: now } : { cancelledAt: now }),
          },
        });
      }

      if (targetStatus === 'CANCELLED') {
        await tx.deliveryOffer.updateMany({
          where: {
            orderId,
            status: 'PENDING',
          },
          data: {
            status: 'CANCELLED',
            respondedAt: now,
          },
        });
      }

      const restaurant = await tx.restaurant.findUnique({
        where: { id: order.restaurant_id },
        select: { lat: true, lng: true, avgPrepMinutes: true },
      });

      return {
        updatedOrder,
        previousStatus: order.status,
        assignedRiderId: order.assigned_rider_id,
        restaurant,
        now,
      };
    });

    // Post-commit side effects:
    // 1. Update Redis active order cache on terminal states
    if (
      (targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') &&
      txResult.assignedRiderId
    ) {
      await riderLocationService.removeActiveOrderForRider(txResult.assignedRiderId, orderId);
    }

    // 2. When transitioning to READY, enqueue dispatch asynchronously in BullMQ.
    //    NEVER run dispatch synchronously inside the HTTP handler.
    if (targetStatus === 'READY') {
      try {
        await enqueueOrderDispatch(orderId, 1, 0);
      } catch (err) {
        // Order commit succeeded; worker recovery sweep will pick up stuck READY orders.
        logger.error({ err, orderId }, 'Failed to enqueue dispatch job immediately after READY commit');
      }
    }

    // 3. Publish realtime SSE tracking event
    const riderLoc = txResult.assignedRiderId
      ? await riderLocationService.getLatestLocation(txResult.assignedRiderId)
      : null;

    const etaMinutes = txResult.restaurant
      ? calculateEtaMinutes({
          orderStatus: targetStatus,
          riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
          restaurantLocation: {
            lat: txResult.restaurant.lat,
            lng: txResult.restaurant.lng,
          },
          deliveryLocation: {
            lat: txResult.updatedOrder.deliveryLat,
            lng: txResult.updatedOrder.deliveryLng,
          },
          speedKmph: env.RIDER_DEFAULT_SPEED_KMPH,
          pickupOverheadMinutes: env.DISPATCH_PICKUP_OVERHEAD_MINUTES,
          restaurantAvgPrepMinutes: txResult.restaurant.avgPrepMinutes,
        })
      : null;

    await publishTrackingEvent({
      eventId: crypto.randomUUID(),
      eventType: 'order.status_changed',
      orderId,
      orderStatus: targetStatus,
      riderId: txResult.assignedRiderId,
      riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
      etaMinutes,
      timestamp: txResult.now.toISOString(),
    });

    return {
      id: txResult.updatedOrder.id,
      status: txResult.updatedOrder.status,
      previousStatus: txResult.previousStatus,
      paymentStatus: txResult.updatedOrder.paymentStatus,
      dispatchStatus: txResult.updatedOrder.dispatchStatus,
      total: Number(txResult.updatedOrder.total),
      assignedRiderId: txResult.assignedRiderId,
      etaMinutes,
      updatedAt: txResult.updatedOrder.updatedAt.toISOString(),
    };
  }

  async getOrderById(orderId: string, actor: AuthUser) {
    const order = await ordersRepository.findOrderByIdWithDetails(orderId);
    if (!order) {
      throw new NotFoundError('Order', 'ORDER_NOT_FOUND');
    }

    const isOwnerCustomer = actor.role === 'CUSTOMER' && actor.customerId === order.customerId;
    const isOwnerRestaurant = actor.role === 'RESTAURANT' && actor.restaurantId === order.restaurantId;
    const isAssignedRider = actor.role === 'RIDER' && actor.riderId === order.assignedRiderId;
    const isAdmin = actor.role === 'ADMIN';

    if (!isOwnerCustomer && !isOwnerRestaurant && !isAssignedRider && !isAdmin) {
      throw new ForbiddenError('You are not authorized to view this order');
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

    const activeAssignment = order.assignments.find((a) => a.status === 'ACTIVE') ?? null;

    return {
      id: order.id,
      status: order.status,
      paymentStatus: order.paymentStatus,
      dispatchStatus: order.dispatchStatus,
      total: Number(order.total),
      subtotal: Number(order.subtotal),
      deliveryFee: Number(order.deliveryFee),
      customerId: order.customerId,
      restaurantId: order.restaurantId,
      restaurant: order.restaurant,
      assignedRiderId: order.assignedRiderId,
      riderLocation: riderLoc
        ? {
            lat: riderLoc.lat,
            lng: riderLoc.lng,
            isOnline: riderLoc.isOnline,
            lastSeenAt: new Date(riderLoc.lastSeenAtMs).toISOString(),
          }
        : null,
      etaMinutes,
      deliveryAddress: order.deliveryAddress,
      deliveryLat: order.deliveryLat,
      deliveryLng: order.deliveryLng,
      items: order.items.map((item) => ({
        id: item.id,
        menuItemId: item.menuItemId,
        name: item.name,
        unitPrice: Number(item.unitPrice),
        quantity: item.quantity,
        lineTotal: Number(item.lineTotal),
      })),
      activeAssignment,
      statusHistory: order.statusHistory,
      timestamps: {
        placedAt: order.placedAt,
        acceptedAt: order.acceptedAt,
        readyAt: order.readyAt,
        pickedUpAt: order.pickedUpAt,
        deliveredAt: order.deliveredAt,
        cancelledAt: order.cancelledAt,
      },
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    };
  }

  /**
   * Deletes expired idempotency records in bounded indexed batches using `expires_at`.
   * Never touches records whose retention window (`expires_at > now`) is still active.
   * Uses Prisma query builders so `Date` comparison matches Prisma's UTC `TIMESTAMP(3)` storage
   * regardless of PostgreSQL session timezone.
   */
  async cleanupExpiredIdempotencyRecords(
    now = new Date(),
    batchSize = 500,
  ): Promise<number> {
    const safeBatch = Math.max(1, Math.min(batchSize, 5000));
    const expired = await prisma.idempotencyRecord.findMany({
      where: {
        expiresAt: { lte: now },
      },
      select: { id: true },
      orderBy: { expiresAt: 'asc' },
      take: safeBatch,
    });

    if (expired.length === 0) {
      return 0;
    }

    const res = await prisma.idempotencyRecord.deleteMany({
      where: {
        id: { in: expired.map((row) => row.id) },
        expiresAt: { lte: now },
      },
    });
    return res.count;
  }
}

export const ordersService = new OrdersService();
