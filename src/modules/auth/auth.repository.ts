import { UserRole } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { RegisterInput } from './auth.schema';

export class AuthRepository {
  async findUserByEmail(email: string) {
    return prisma.user.findUnique({
      where: { email },
      include: {
        customer: true,
        restaurant: true,
        rider: true,
      },
    });
  }

  async findUserById(userId: string) {
    return prisma.user.findUnique({
      where: { id: userId },
      include: {
        customer: true,
        restaurant: true,
        rider: true,
      },
    });
  }

  async createUserWithProfile(input: RegisterInput, passwordHash: string) {
    return prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: input.email,
          passwordHash,
          name: input.name,
          phone: input.phone,
          role: input.role as UserRole,
        },
      });

      let customer = null;
      let restaurant = null;
      let rider = null;

      if (input.role === 'CUSTOMER') {
        customer = await tx.customer.create({
          data: {
            userId: user.id,
            defaultAddress: input.defaultAddress,
            defaultLat: input.defaultLat,
            defaultLng: input.defaultLng,
          },
        });
      } else if (input.role === 'RESTAURANT') {
        restaurant = await tx.restaurant.create({
          data: {
            userId: user.id,
            name: input.restaurantName ?? input.name,
            address: input.restaurantAddress ?? 'Default Address',
            lat: input.lat ?? 28.6139,
            lng: input.lng ?? 77.209,
            avgPrepMinutes: input.avgPrepMinutes ?? 15,
          },
        });
      } else if (input.role === 'RIDER') {
        rider = await tx.rider.create({
          data: {
            userId: user.id,
            capacity: input.capacity ?? 2,
            vehicleType: input.vehicleType ?? 'BIKE',
            isAvailable: true,
          },
        });
      }

      return { user, customer, restaurant, rider };
    });
  }
}

export const authRepository = new AuthRepository();
