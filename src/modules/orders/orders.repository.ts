import { prisma } from '../../config/prisma';

export class OrdersRepository {
  async findOrderByIdWithDetails(orderId: string) {
    return prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: true,
        restaurant: {
          select: {
            id: true,
            name: true,
            address: true,
            lat: true,
            lng: true,
            avgPrepMinutes: true,
          },
        },
        customer: {
          select: {
            id: true,
            userId: true,
            defaultAddress: true,
          },
        },
        assignedRider: {
          select: {
            id: true,
            userId: true,
            vehicleType: true,
          },
        },
        payments: {
          orderBy: { createdAt: 'desc' },
        },
        assignments: {
          orderBy: { assignedAt: 'desc' },
        },
        statusHistory: {
          orderBy: { createdAt: 'asc' },
        },
        offers: {
          orderBy: { offeredAt: 'asc' },
          select: {
            id: true,
            riderId: true,
            status: true,
            distanceKm: true,
            attemptNumber: true,
            offeredAt: true,
            expiresAt: true,
            respondedAt: true,
          },
        },
      },
    });
  }

  async findIdempotencyRecord(customerId: string, key: string) {
    return prisma.idempotencyRecord.findUnique({
      where: {
        customerId_key: {
          customerId,
          key,
        },
      },
    });
  }
}

export const ordersRepository = new OrdersRepository();
