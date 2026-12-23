import { prisma } from '../../config/prisma';

export class CatalogRepository {
  async listRestaurants() {
    return prisma.restaurant.findMany({
      include: {
        menuItems: {
          where: { isAvailable: true },
          orderBy: { name: 'asc' },
        },
      },
      orderBy: { name: 'asc' },
    });
  }

  async findRestaurantById(id: string) {
    return prisma.restaurant.findUnique({
      where: { id },
      include: {
        menuItems: {
          orderBy: { name: 'asc' },
        },
      },
    });
  }

  async updateRestaurant(
    id: string,
    data: {
      name?: string;
      address?: string;
      lat?: number;
      lng?: number;
      isOpen?: boolean;
      avgPrepMinutes?: number;
    },
  ) {
    return prisma.restaurant.update({
      where: { id },
      data,
    });
  }

  async createMenuItem(
    restaurantId: string,
    data: { name: string; description?: string; price: number; isAvailable?: boolean },
  ) {
    return prisma.menuItem.create({
      data: {
        restaurantId,
        name: data.name,
        description: data.description,
        price: data.price,
        isAvailable: data.isAvailable ?? true,
      },
    });
  }

  async findCustomerById(id: string) {
    return prisma.customer.findUnique({
      where: { id },
      include: {
        user: {
          select: { id: true, name: true, email: true, phone: true, role: true },
        },
      },
    });
  }
}

export const catalogRepository = new CatalogRepository();
