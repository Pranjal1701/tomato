import { prisma } from '../../config/prisma';

export class RidersRepository {
  async findById(riderId: string) {
    return prisma.rider.findUnique({
      where: { id: riderId },
    });
  }

  async findPendingOffersForRider(riderId: string) {
    return prisma.deliveryOffer.findMany({
      where: {
        riderId,
        status: 'PENDING',
        expiresAt: {
          gt: new Date(),
        },
      },
      select: {
        id: true,
        orderId: true,
      },
      orderBy: {
        offeredAt: 'asc',
      },
    });
  }

  async findActiveAssignedOrders(riderId: string) {
    return prisma.deliveryAssignment.findMany({
      where: {
        riderId,
        status: 'ACTIVE',
      },
      include: {
        order: {
          include: {
            restaurant: {
              select: { lat: true, lng: true, avgPrepMinutes: true },
            },
          },
        },
      },
    });
  }
}

export const ridersRepository = new RidersRepository();
