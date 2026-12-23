import { prisma } from '../../config/prisma';
import { env } from '../../config/env';
import { calculateEtaMinutes } from '../../common/geo';
import { riderLocationService } from '../riders/riders.location.service';
import { analyticsService } from '../analytics/analytics.service';
import { DelayClassificationResult } from '../analytics/delayClassifier';

export interface ToolCallRecord {
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
}

export interface OrderAccessScope {
  role: 'CUSTOMER' | 'RESTAURANT' | 'RIDER' | 'ADMIN';
  customerId?: string;
  restaurantId?: string;
  riderId?: string;
}

export async function get_order_details(
  orderId: string,
  customerId?: string,
  scope?: OrderAccessScope,
) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      restaurant: { select: { id: true, name: true, lat: true, lng: true, avgPrepMinutes: true } },
      items: { select: { name: true, quantity: true, unitPrice: true, lineTotal: true } },
    },
  });

  if (!order) {
    return { found: false, reason: 'Order not found' };
  }

  // Fail-closed authorization check across all non-ADMIN roles.
  if (scope) {
    if (scope.role === 'CUSTOMER') {
      if (!scope.customerId || order.customerId !== scope.customerId) {
        return { found: false, reason: 'Order unavailable for this account' };
      }
    } else if (scope.role === 'RESTAURANT') {
      if (!scope.restaurantId || order.restaurantId !== scope.restaurantId) {
        return { found: false, reason: 'Order unavailable for this account' };
      }
    } else if (scope.role === 'RIDER') {
      if (!scope.riderId || order.assignedRiderId !== scope.riderId) {
        return { found: false, reason: 'Order unavailable for this account' };
      }
    }
  } else if (customerId && order.customerId !== customerId) {
    return { found: false, reason: 'Order does not belong to this customer' };
  }

  return {
    found: true,
    orderId: order.id,
    status: order.status,
    paymentStatus: order.paymentStatus,
    dispatchStatus: order.dispatchStatus,
    total: Number(order.total),
    restaurantName: order.restaurant.name,
    deliveryAddress: order.deliveryAddress,
    assignedRiderId: order.assignedRiderId,
    items: order.items.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      unitPrice: Number(item.unitPrice),
      lineTotal: Number(item.lineTotal),
    })),
  };
}

export async function get_order_status(orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      paymentStatus: true,
      dispatchStatus: true,
      assignedRiderId: true,
      updatedAt: true,
    },
  });

  if (!order) {
    return { found: false, reason: 'Order not found' };
  }

  return {
    found: true,
    orderId: order.id,
    status: order.status,
    paymentStatus: order.paymentStatus,
    dispatchStatus: order.dispatchStatus,
    assignedRiderId: order.assignedRiderId,
    updatedAt: order.updatedAt.toISOString(),
  };
}

export async function get_rider_location(orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { assignedRiderId: true },
  });

  if (!order) {
    return { available: false, reason: 'Order not found' };
  }
  if (!order.assignedRiderId) {
    return { available: false, reason: 'No rider has been assigned to this order yet' };
  }

  const location = await riderLocationService.getLatestLocation(order.assignedRiderId);
  if (!location) {
    return {
      available: false,
      riderId: order.assignedRiderId,
      reason: 'Rider location is currently unavailable',
    };
  }

  return {
    available: true,
    riderId: location.riderId,
    lat: location.lat,
    lng: location.lng,
    isOnline: location.isOnline,
    lastSeenAt: new Date(location.lastSeenAtMs).toISOString(),
  };
}

export async function calculate_delivery_eta(orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      restaurant: { select: { lat: true, lng: true, avgPrepMinutes: true } },
    },
  });

  if (!order) {
    return { available: false, reason: 'Order not found' };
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
    available: etaMinutes !== null,
    orderId: order.id,
    orderStatus: order.status,
    etaMinutes,
    basis: riderLoc ? 'rider_location_haversine' : 'restaurant_location_haversine',
  };
}

export async function get_order_timeline(orderId: string) {
  const history = await prisma.orderStatusHistory.findMany({
    where: { orderId },
    orderBy: { createdAt: 'asc' },
    select: {
      fromStatus: true,
      toStatus: true,
      changedByRole: true,
      reason: true,
      createdAt: true,
    },
  });

  if (history.length === 0) {
    return { found: false, events: [] };
  }

  return {
    found: true,
    events: history.map((h) => ({
      fromStatus: h.fromStatus,
      toStatus: h.toStatus,
      changedByRole: h.changedByRole,
      reason: h.reason,
      at: h.createdAt.toISOString(),
    })),
  };
}

export async function classify_order_delay(orderId: string): Promise<DelayClassificationResult | null> {
  return analyticsService.classifyOrderDelayById(orderId);
}
