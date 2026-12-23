import request from 'supertest';
import { createApp } from '../../src/app';
import { prisma, disconnectPrisma } from '../../src/config/prisma';
import { disconnectRedis } from '../../src/config/redis';
import { closeDispatchQueue } from '../../src/modules/dispatch/dispatch.queue';
import { dispatchService } from '../../src/modules/dispatch/dispatch.service';
import { resetDatabaseAndRedis } from './helpers';

describe('Dispatch Concurrency & Locking Guarantees', () => {
  const app = createApp();

  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    await resetDatabaseAndRedis();
  });

  afterAll(async () => {
    await closeDispatchQueue();
    await disconnectRedis();
    await disconnectPrisma();
  });

  test('enforces rider capacity under simultaneous offer acceptance', async () => {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 3,
        near: { lat: 28.6139, lng: 77.209 },
        rider_capacity: 1,
      });

    const rider = evalRes.body.riders[0];
    const restaurantId = evalRes.body.restaurants[0].id as string;
    const customers = evalRes.body.customers as Array<{ id: string; token: string }>;

    const orders = await Promise.all(
      customers.map((c) =>
        prisma.order.create({
          data: {
            customerId: c.id,
            restaurantId,
            status: 'READY',
            paymentStatus: 'SUCCEEDED',
            dispatchStatus: 'OFFERING',
            subtotal: 100,
            deliveryFee: 0,
            total: 100,
            deliveryAddress: 'Test Addr',
            deliveryLat: 28.62,
            deliveryLng: 77.21,
            readyAt: new Date(),
          },
        }),
      ),
    );

    const offers = await Promise.all(
      orders.map((order) =>
        prisma.deliveryOffer.create({
          data: {
            orderId: order.id,
            riderId: rider.id,
            status: 'PENDING',
            distanceKm: 0.5,
            expiresAt: new Date(Date.now() + 30_000),
          },
        }),
      ),
    );

    // Fire all 3 accept calls concurrently for the same rider (capacity = 1)
    const responses = await Promise.all(
      offers.map((offer) =>
        request(app)
          .post(`/api/riders/${rider.id}/offers/${offer.id}/accept`)
          .set('Authorization', `Bearer ${rider.token}`),
      ),
    );

    const successes = responses.filter((r) => r.status === 200);
    const conflicts = responses.filter((r) => r.status === 409);

    expect(successes).toHaveLength(1);
    expect(conflicts).toHaveLength(2);

    const activeAssignments = await prisma.deliveryAssignment.count({
      where: { riderId: rider.id, status: 'ACTIVE' },
    });
    expect(activeAssignments).toBe(1);
  });

  test('prevents duplicate assignments when multiple workers dispatch the same order simultaneously', async () => {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 5,
        restaurants: 1,
        customers: 1,
        near: { lat: 28.6139, lng: 77.209 },
        rider_capacity: 2,
      });

    const restaurantId = evalRes.body.restaurants[0].id as string;
    const customerId = evalRes.body.customers[0].id as string;

    const order = await prisma.order.create({
      data: {
        customerId,
        restaurantId,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        dispatchStatus: 'QUEUED',
        subtotal: 100,
        deliveryFee: 0,
        total: 100,
        deliveryAddress: 'Test Addr',
        deliveryLat: 28.62,
        deliveryLng: 77.21,
        readyAt: new Date(),
      },
    });

    const results = await Promise.all(
      Array.from({ length: 10 }, () => dispatchService.dispatchOrder(order.id, 1)),
    );

    const createdOffers = results.filter((r) => r.outcome === 'OFFER_CREATED');
    expect(createdOffers).toHaveLength(1);

    const pendingCount = await prisma.deliveryOffer.count({
      where: { orderId: order.id, status: 'PENDING' },
    });
    expect(pendingCount).toBe(1);
  });

  test('accept racing with offer expiry never produces duplicate or invalid assignments', async () => {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 28.6139, lng: 77.209 },
        rider_capacity: 1,
      });

    const rider = evalRes.body.riders[0];
    const order = await prisma.order.create({
      data: {
        customerId: evalRes.body.customers[0].id,
        restaurantId: evalRes.body.restaurants[0].id,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        dispatchStatus: 'OFFERING',
        subtotal: 100,
        deliveryFee: 0,
        total: 100,
        deliveryAddress: 'Test Addr',
        deliveryLat: 28.62,
        deliveryLng: 77.21,
        readyAt: new Date(),
      },
    });

    const offer = await prisma.deliveryOffer.create({
      data: {
        orderId: order.id,
        riderId: rider.id,
        status: 'PENDING',
        distanceKm: 0.4,
        expiresAt: new Date(Date.now() - 10),
      },
    });

    const [acceptRes, expireRes] = await Promise.allSettled([
      dispatchService.acceptOffer(rider.id, offer.id, {
        userId: 'admin',
        role: 'ADMIN',
        email: 'admin@tomato.test',
      }),
      dispatchService.expireOffer(order.id, offer.id),
    ]);

    expect(acceptRes.status).toBe('rejected');
    expect(expireRes.status).toBe('fulfilled');

    const assignments = await prisma.deliveryAssignment.count({
      where: { orderId: order.id, status: 'ACTIVE' },
    });
    expect(assignments).toBe(0);
  });

  test('100 concurrent acceptance attempts on the same offer yield exactly 1 assignment and 99 HTTP 409s', async () => {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 28.6139, lng: 77.209 },
        rider_capacity: 5,
      });

    const rider = evalRes.body.riders[0];
    const order = await prisma.order.create({
      data: {
        customerId: evalRes.body.customers[0].id,
        restaurantId: evalRes.body.restaurants[0].id,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        dispatchStatus: 'OFFERING',
        subtotal: 100,
        deliveryFee: 0,
        total: 100,
        deliveryAddress: 'Stress Same Offer Addr',
        deliveryLat: 28.62,
        deliveryLng: 77.21,
        readyAt: new Date(),
      },
    });

    const offer = await prisma.deliveryOffer.create({
      data: {
        orderId: order.id,
        riderId: rider.id,
        status: 'PENDING',
        distanceKm: 0.3,
        expiresAt: new Date(Date.now() + 30_000),
      },
    });

    // Fire 100 simultaneous HTTP acceptance requests for the exact same offer
    const responses = await Promise.all(
      Array.from({ length: 100 }, () =>
        request(app)
          .post(`/api/riders/${rider.id}/offers/${offer.id}/accept`)
          .set('Authorization', `Bearer ${rider.token}`),
      ),
    );

    const successes = responses.filter((r) => r.status === 200);
    const conflicts = responses.filter((r) => r.status === 409);

    expect(successes).toHaveLength(1);
    expect(conflicts).toHaveLength(99);

    const activeAssignments = await prisma.deliveryAssignment.count({
      where: { orderId: order.id, status: 'ACTIVE' },
    });
    const acceptedOffers = await prisma.deliveryOffer.count({
      where: { orderId: order.id, status: 'ACCEPTED' },
    });
    expect(activeAssignments).toBe(1);
    expect(acceptedOffers).toBe(1);
  });

  test('100 concurrent acceptance attempts across 100 orders for one rider (capacity=2) accept exactly 2', async () => {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 28.6139, lng: 77.209 },
        rider_capacity: 2,
      });

    const rider = evalRes.body.riders[0];
    const restaurantId = evalRes.body.restaurants[0].id as string;
    const customerId = evalRes.body.customers[0].id as string;

    const orders = await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        prisma.order.create({
          data: {
            customerId,
            restaurantId,
            status: 'READY',
            paymentStatus: 'SUCCEEDED',
            dispatchStatus: 'OFFERING',
            subtotal: 100,
            deliveryFee: 0,
            total: 100,
            deliveryAddress: `Capacity Stress Addr ${i}`,
            deliveryLat: 28.62,
            deliveryLng: 77.21,
            readyAt: new Date(),
          },
        }),
      ),
    );

    const offers = await Promise.all(
      orders.map((order) =>
        prisma.deliveryOffer.create({
          data: {
            orderId: order.id,
            riderId: rider.id,
            status: 'PENDING',
            distanceKm: 0.4,
            expiresAt: new Date(Date.now() + 30_000),
          },
        }),
      ),
    );

    // Fire 100 concurrent HTTP accept requests across 100 distinct offers for the same rider
    const responses = await Promise.all(
      offers.map((offer) =>
        request(app)
          .post(`/api/riders/${rider.id}/offers/${offer.id}/accept`)
          .set('Authorization', `Bearer ${rider.token}`),
      ),
    );

    const successes = responses.filter((r) => r.status === 200);
    const conflicts = responses.filter((r) => r.status === 409);

    expect(successes).toHaveLength(2);
    expect(conflicts).toHaveLength(98);

    const riderAssignments = await prisma.deliveryAssignment.count({
      where: { riderId: rider.id, status: 'ACTIVE' },
    });
    expect(riderAssignments).toBe(2);
  });

  test('expiring an offer rejects late acceptance (409) and automatically moves to the next nearest rider', async () => {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 28.6139, lng: 77.209 },
        rider_capacity: 1,
      });

    const [rider1, rider2] = evalRes.body.riders as Array<{ id: string; token: string }>;
    const restaurantId = evalRes.body.restaurants[0].id as string;
    const customerId = evalRes.body.customers[0].id as string;

    // Position rider1 closer than rider2
    await request(app)
      .post(`/api/riders/${rider1.id}/location`)
      .set('Authorization', `Bearer ${rider1.token}`)
      .send({ lat: 28.614, lng: 77.2091 });
    await request(app)
      .post(`/api/riders/${rider2.id}/location`)
      .set('Authorization', `Bearer ${rider2.token}`)
      .send({ lat: 28.625, lng: 77.22 });

    const order = await prisma.order.create({
      data: {
        customerId,
        restaurantId,
        status: 'READY',
        paymentStatus: 'SUCCEEDED',
        dispatchStatus: 'QUEUED',
        subtotal: 100,
        deliveryFee: 0,
        total: 100,
        deliveryAddress: 'Expiry Re-Dispatch Addr',
        deliveryLat: 28.62,
        deliveryLng: 77.21,
        readyAt: new Date(),
      },
    });

    const firstOffer = await dispatchService.dispatchOrder(order.id, 1);
    expect(firstOffer.outcome).toBe('OFFER_CREATED');
    expect(firstOffer.riderId).toBe(rider1.id);

    // Force-expire first offer past TTL
    await prisma.deliveryOffer.update({
      where: { id: firstOffer.offerId! },
      data: { expiresAt: new Date(Date.now() - 5000) },
    });

    // Late acceptance must return HTTP 409 and create no assignment
    const lateRes = await request(app)
      .post(`/api/riders/${rider1.id}/offers/${firstOffer.offerId!}/accept`)
      .set('Authorization', `Bearer ${rider1.token}`);
    expect(lateRes.status).toBe(409);

    const assignmentsAfterLate = await prisma.deliveryAssignment.count({
      where: { orderId: order.id, status: 'ACTIVE' },
    });
    expect(assignmentsAfterLate).toBe(0);

    // Next dispatch attempt must skip rider1 (who expired) and offer to rider2
    const secondOffer = await dispatchService.dispatchOrder(order.id, 2);
    expect(secondOffer.outcome).toBe('OFFER_CREATED');
    expect(secondOffer.riderId).toBe(rider2.id);

    // Rider2 accepts cleanly
    const rider2Accept = await request(app)
      .post(`/api/riders/${rider2.id}/offers/${secondOffer.offerId!}/accept`)
      .set('Authorization', `Bearer ${rider2.token}`);
    expect(rider2Accept.status).toBe(200);
  });
});
