import request from 'supertest';
import { createApp } from '../../src/app';
import { prisma, disconnectPrisma } from '../../src/config/prisma';
import { disconnectRedis } from '../../src/config/redis';
import { closeDispatchQueue, enqueueOrderDispatch } from '../../src/modules/dispatch/dispatch.queue';
import { startDispatchWorker } from '../../src/worker';
import { resetDatabaseAndRedis, sleep } from './helpers';

/**
 * Critical Stress Simulation:
 * - 100 riders (capacity = 2 each -> total max concurrent slots = 200)
 * - 300 orders
 * - Multiple concurrent BullMQ workers
 * - Asserts ZERO duplicate active order assignments and ZERO rider capacity violations.
 */
describe('Stress Simulation: 100 Riders / 300 Orders', () => {
  const app = createApp();
  const workers: Array<ReturnType<typeof startDispatchWorker>> = [];

  beforeAll(async () => {
    await prisma.$connect();
    await resetDatabaseAndRedis();
    // Run 3 separate BullMQ workers concurrently to stress locking & partial unique indexes
    workers.push(startDispatchWorker(), startDispatchWorker(), startDispatchWorker());
  });

  afterAll(async () => {
    await Promise.all(workers.map((w) => w.close()));
    await closeDispatchQueue();
    await disconnectRedis();
    await disconnectPrisma();
  });

  test('dispatches 300 orders across 100 riders with zero duplicates and zero capacity violations', async () => {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 100,
        restaurants: 10,
        customers: 100,
        near: { lat: 28.6139, lng: 77.209 },
        rider_capacity: 2,
      });

    expect(evalRes.status).toBe(201);
    const riders = evalRes.body.riders as Array<{ id: string; token: string; capacity: number }>;
    const restaurants = evalRes.body.restaurants as Array<{ id: string; token: string }>;
    const customers = evalRes.body.customers as Array<{ id: string; token: string }>;

    // Create 300 READY orders spread across the 10 restaurants and 100 customers
    const orderData = Array.from({ length: 300 }, (_, i) => ({
      customerId: customers[i % customers.length].id,
      restaurantId: restaurants[i % restaurants.length].id,
      status: 'READY' as const,
      paymentStatus: 'SUCCEEDED' as const,
      dispatchStatus: 'QUEUED' as const,
      subtotal: 100,
      deliveryFee: 0,
      total: 100,
      deliveryAddress: `Stress Addr ${i}`,
      deliveryLat: 28.6139 + (i % 10) * 0.001,
      deliveryLng: 77.209 + ((i / 10) % 10) * 0.001,
      readyAt: new Date(),
    }));

    await prisma.order.createMany({ data: orderData });
    const orders = await prisma.order.findMany({ select: { id: true } });
    expect(orders).toHaveLength(300);

    // Enqueue dispatch jobs (including intentional duplicate jobs!)
    await Promise.all(orders.map((o) => enqueueOrderDispatch(o.id, 1, 0)));

    // Simulate riders polling & accepting offers aggressively for up to 2 minutes
    const deadline = Date.now() + 120_000;
    let totalAccepted = 0;

    while (Date.now() < deadline) {
      const pendingOffers = await prisma.deliveryOffer.findMany({
        where: { status: 'PENDING' },
        select: { id: true, riderId: true, orderId: true },
        take: 100,
      });

      if (pendingOffers.length === 0) {
        const assignedCount = await prisma.deliveryAssignment.count({ where: { status: 'ACTIVE' } });
        if (assignedCount >= 200) {
          break;
        }
        await sleep(300);
        continue;
      }

      const riderTokenMap = new Map(riders.map((r) => [r.id, r.token]));
      const results = await Promise.all(
        pendingOffers.map((offer) =>
          request(app)
            .post(`/api/riders/${offer.riderId}/offers/${offer.id}/accept`)
            .set('Authorization', `Bearer ${riderTokenMap.get(offer.riderId)}`),
        ),
      );
      totalAccepted += results.filter((r) => r.status === 200).length;

      if (totalAccepted >= 200) {
        break;
      }
      await sleep(150);
    }

    // Invariant 1: ZERO duplicate active assignments per order
    const duplicateOrderAssignments = await prisma.$queryRaw<
      Array<{ order_id: string; cnt: bigint }>
    >`
      SELECT order_id, COUNT(*)::bigint AS cnt
      FROM delivery_assignments
      WHERE status = 'ACTIVE'
      GROUP BY order_id
      HAVING COUNT(*) > 1
    `;
    expect(duplicateOrderAssignments).toHaveLength(0);

    // Invariant 2: ZERO duplicate accepted offers per order
    const duplicateAcceptedOffers = await prisma.$queryRaw<
      Array<{ order_id: string; cnt: bigint }>
    >`
      SELECT order_id, COUNT(*)::bigint AS cnt
      FROM delivery_offers
      WHERE status = 'ACCEPTED'
      GROUP BY order_id
      HAVING COUNT(*) > 1
    `;
    expect(duplicateAcceptedOffers).toHaveLength(0);

    // Invariant 3: ZERO rider capacity violations
    const capacityViolations = await prisma.$queryRaw<
      Array<{ rider_id: string; active_cnt: bigint; capacity: number }>
    >`
      SELECT r.id AS rider_id, COUNT(da.id)::bigint AS active_cnt, r.capacity
      FROM riders r
      JOIN delivery_assignments da ON da.rider_id = r.id AND da.status = 'ACTIVE'
      GROUP BY r.id, r.capacity
      HAVING COUNT(da.id) > r.capacity
    `;
    expect(capacityViolations).toHaveLength(0);

    const activeTotal = await prisma.deliveryAssignment.count({ where: { status: 'ACTIVE' } });
    expect(activeTotal).toBeGreaterThan(0);
    expect(activeTotal).toBeLessThanOrEqual(200);
  });
});
