import bcrypt from 'bcryptjs';
import { PrismaClient, UserRole } from '@prisma/client';
import dotenv from 'dotenv';

dotenv.config();

const prisma = new PrismaClient();

function resolveSeedPassword(): string {
  const fromEnv = process.env.SEED_DEFAULT_PASSWORD?.trim();
  if (fromEnv && fromEnv.length >= 8) {
    return fromEnv;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('SEED_DEFAULT_PASSWORD (>= 8 chars) is required when seeding in production');
  }
  return 'Tomato@12345';
}

async function main(): Promise<void> {
  const passwordHash = await bcrypt.hash(resolveSeedPassword(), 10);

  // 1. Admin account
  await prisma.user.upsert({
    where: { email: 'admin@tomato.dev' },
    update: {},
    create: {
      email: 'admin@tomato.dev',
      passwordHash,
      name: 'Tomato Admin',
      phone: '+91-9000000001',
      role: UserRole.ADMIN,
    },
  });

  // 2. Customers
  const customers = [
    {
      email: 'alice@tomato.dev',
      name: 'Alice Sharma',
      phone: '+91-9000000101',
      defaultAddress: 'Connaught Place, Block A, New Delhi',
      defaultLat: 28.6315,
      defaultLng: 77.2167,
    },
    {
      email: 'bob@tomato.dev',
      name: 'Bob Verma',
      phone: '+91-9000000102',
      defaultAddress: 'Khan Market, New Delhi',
      defaultLat: 28.6001,
      defaultLng: 77.227,
    },
  ];

  for (const c of customers) {
    const user = await prisma.user.upsert({
      where: { email: c.email },
      update: {},
      create: {
        email: c.email,
        passwordHash,
        name: c.name,
        phone: c.phone,
        role: UserRole.CUSTOMER,
      },
    });

    await prisma.customer.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        defaultAddress: c.defaultAddress,
        defaultLat: c.defaultLat,
        defaultLng: c.defaultLng,
      },
    });
  }

  // 3. Restaurants & menu items
  const restaurants = [
    {
      email: 'spice@tomato.dev',
      ownerName: 'Rajesh Gupta',
      name: 'Spice Route Kitchen',
      address: 'Janpath Road, New Delhi',
      lat: 28.6139,
      lng: 77.209,
      avgPrepMinutes: 15,
      items: [
        { name: 'Butter Chicken', description: 'Creamy tomato gravy', price: 320 },
        { name: 'Paneer Tikka Masala', description: 'Char-grilled cottage cheese', price: 280 },
        { name: 'Garlic Naan', description: 'Tandoor-baked flatbread', price: 60 },
      ],
    },
    {
      email: 'pizza@tomato.dev',
      ownerName: 'Elena Rossi',
      name: 'Tomato Woodfire Pizza',
      address: 'Karol Bagh, New Delhi',
      lat: 28.6519,
      lng: 77.1909,
      avgPrepMinutes: 12,
      items: [
        { name: 'Margherita Pizza', description: 'San Marzano tomato & basil', price: 250 },
        { name: 'Pepperoni Pizza', description: 'Classic crispy pepperoni', price: 380 },
        { name: 'Tiramisu', description: 'Espresso mascarpone dessert', price: 220 },
      ],
    },
  ];

  for (const r of restaurants) {
    const user = await prisma.user.upsert({
      where: { email: r.email },
      update: {},
      create: {
        email: r.email,
        passwordHash,
        name: r.ownerName,
        role: UserRole.RESTAURANT,
      },
    });

    const restaurant = await prisma.restaurant.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        name: r.name,
        address: r.address,
        lat: r.lat,
        lng: r.lng,
        isOpen: true,
        avgPrepMinutes: r.avgPrepMinutes,
      },
    });

    for (const item of r.items) {
      const existing = await prisma.menuItem.findFirst({
        where: { restaurantId: restaurant.id, name: item.name },
      });
      if (!existing) {
        await prisma.menuItem.create({
          data: {
            restaurantId: restaurant.id,
            name: item.name,
            description: item.description,
            price: item.price,
            isAvailable: true,
          },
        });
      }
    }
  }

  // 4. Riders
  const riders = [
    {
      email: 'rider1@tomato.dev',
      name: 'Vikram Singh',
      phone: '+91-9000000201',
      capacity: 2,
      vehicleType: 'BIKE',
    },
    {
      email: 'rider2@tomato.dev',
      name: 'Arjun Patel',
      phone: '+91-9000000202',
      capacity: 2,
      vehicleType: 'SCOOTER',
    },
    {
      email: 'rider3@tomato.dev',
      name: 'Priya Nair',
      phone: '+91-9000000203',
      capacity: 3,
      vehicleType: 'EV_BIKE',
    },
  ];

  for (const riderData of riders) {
    const user = await prisma.user.upsert({
      where: { email: riderData.email },
      update: {},
      create: {
        email: riderData.email,
        passwordHash,
        name: riderData.name,
        phone: riderData.phone,
        role: UserRole.RIDER,
      },
    });

    await prisma.rider.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        capacity: riderData.capacity,
        vehicleType: riderData.vehicleType,
        isAvailable: true,
      },
    });
  }

  console.log('Seed completed: 1 admin, 2 customers, 2 restaurants (6 menu items), 3 riders.');
}

main()
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
