import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { prisma } from '../../config/prisma';
import { logger } from '../../config/logger';
import { signToken } from '../../middleware/auth';
import { riderLocationService } from '../riders/riders.location.service';
import { CreateEvalActorsInput } from './eval.schema';

export interface EvalActorsResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

/**
 * Generates real PostgreSQL actors and valid JWT tokens for automated evaluations.
 * Only reachable when ENABLE_EVAL_ENDPOINTS=true.
 */
export class EvalService {
  async createActors(input: CreateEvalActorsInput): Promise<EvalActorsResponse> {
    const batchId = crypto.randomBytes(4).toString('hex');
    const sharedPasswordHash = await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 6);

    const result = await prisma.$transaction(
      async (tx) => {
        const riders: EvalActorsResponse['riders'] = [];
        const restaurants: EvalActorsResponse['restaurants'] = [];
        const customers: EvalActorsResponse['customers'] = [];

        for (let i = 0; i < input.riders; i++) {
          const email = `eval-rider-${batchId}-${i}@tomato.test`;
          const user = await tx.user.create({
            data: {
              email,
              passwordHash: sharedPasswordHash,
              name: `Eval Rider ${i + 1}`,
              role: 'RIDER',
            },
          });
          const rider = await tx.rider.create({
            data: {
              userId: user.id,
              capacity: input.rider_capacity,
              isAvailable: true,
              vehicleType: 'BIKE',
            },
          });
          const token = signToken({
            userId: user.id,
            role: 'RIDER',
            email,
            riderId: rider.id,
          });
          riders.push({ id: rider.id, token, capacity: rider.capacity });
        }

        for (let i = 0; i < input.restaurants; i++) {
          const email = `eval-restaurant-${batchId}-${i}@tomato.test`;
          const latOffset = ((i % 5) - 2) * 0.002;
          const lngOffset = (Math.floor(i / 5) - 1) * 0.002;
          const user = await tx.user.create({
            data: {
              email,
              passwordHash: sharedPasswordHash,
              name: `Eval Restaurant ${i + 1}`,
              role: 'RESTAURANT',
            },
          });
          const restaurant = await tx.restaurant.create({
            data: {
              userId: user.id,
              name: `Eval Kitchen ${batchId}-${i + 1}`,
              address: `Sector ${i + 1}, Tomato Eval Zone`,
              lat: input.near.lat + latOffset,
              lng: input.near.lng + lngOffset,
              isOpen: true,
              avgPrepMinutes: 15,
              menuItems: {
                create: [
                  {
                    name: 'Tomato Margherita Pizza',
                    description: 'Evaluation menu item',
                    price: 100.0,
                    isAvailable: true,
                  },
                  {
                    name: 'Classic Masala Burger',
                    description: 'Evaluation menu item',
                    price: 150.0,
                    isAvailable: true,
                  },
                ],
              },
            },
          });
          const token = signToken({
            userId: user.id,
            role: 'RESTAURANT',
            email,
            restaurantId: restaurant.id,
          });
          restaurants.push({ id: restaurant.id, token });
        }

        for (let i = 0; i < input.customers; i++) {
          const email = `eval-customer-${batchId}-${i}@tomato.test`;
          const latOffset = ((i % 10) - 5) * 0.002;
          const lngOffset = ((Math.floor(i / 10) % 10) - 5) * 0.002;
          const user = await tx.user.create({
            data: {
              email,
              passwordHash: sharedPasswordHash,
              name: `Eval Customer ${i + 1}`,
              role: 'CUSTOMER',
            },
          });
          const customer = await tx.customer.create({
            data: {
              userId: user.id,
              defaultAddress: `Customer Home ${i + 1}`,
              defaultLat: input.near.lat + latOffset,
              defaultLng: input.near.lng + lngOffset,
            },
          });
          const token = signToken({
            userId: user.id,
            role: 'CUSTOMER',
            email,
            customerId: customer.id,
          });
          customers.push({ id: customer.id, token });
        }

        return { riders, restaurants, customers };
      },
      { timeout: 60000, maxWait: 10000 },
    );

    // Seed initial GEO coordinates in Redis near `input.near` so riders can be discovered immediately
    try {
      await Promise.all(
        result.riders.map((rider, idx) => {
          const angle = (idx * 2 * Math.PI) / Math.max(result.riders.length, 1);
          const radiusDeg = 0.001 + (idx % 10) * 0.0008;
          return riderLocationService.updateLocation(
            rider.id,
            input.near.lat + Math.sin(angle) * radiusDeg,
            input.near.lng + Math.cos(angle) * radiusDeg,
          );
        }),
      );
    } catch (err) {
      logger.warn({ err }, 'Failed to seed initial Redis GEO coordinates for eval riders');
    }

    return result;
  }
}

export const evalService = new EvalService();
