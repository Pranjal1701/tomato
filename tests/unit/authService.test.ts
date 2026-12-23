import bcrypt from 'bcryptjs';
import { authRepository } from '../../src/modules/auth/auth.repository';
import { authService } from '../../src/modules/auth/auth.service';
import { verifyToken } from '../../src/middleware/auth';
import { ConflictError, NotFoundError, UnauthorizedError } from '../../src/common/errors';

jest.mock('../../src/modules/auth/auth.repository', () => ({
  authRepository: {
    findUserByEmail: jest.fn(),
    findUserById: jest.fn(),
    createUserWithProfile: jest.fn(),
  },
}));

const mockedRepo = authRepository as jest.Mocked<typeof authRepository>;

describe('AuthService', () => {
  afterEach(() => {
    jest.resetAllMocks();
  });

  test('registers a CUSTOMER and returns a valid role-scoped JWT without passwordHash', async () => {
    mockedRepo.findUserByEmail.mockResolvedValue(null);
    mockedRepo.createUserWithProfile.mockResolvedValue({
      user: {
        id: 'user-cust-1',
        email: 'alice@tomato.dev',
        passwordHash: 'hashed-pw',
        name: 'Alice',
        phone: null,
        role: 'CUSTOMER',
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      customer: {
        id: 'cust-1',
        userId: 'user-cust-1',
        defaultAddress: 'CP',
        defaultLat: 28.63,
        defaultLng: 77.21,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      restaurant: null,
      rider: null,
    });

    const result = await authService.register({
      email: 'alice@tomato.dev',
      password: 'Password123!',
      name: 'Alice',
      role: 'CUSTOMER',
      defaultAddress: 'CP',
      defaultLat: 28.63,
      defaultLng: 77.21,
    });

    expect(mockedRepo.createUserWithProfile).toHaveBeenCalledTimes(1);
    const passedHash = mockedRepo.createUserWithProfile.mock.calls[0][1];
    expect(passedHash).not.toBe('Password123!');
    expect(await bcrypt.compare('Password123!', passedHash)).toBe(true);

    const decoded = verifyToken(result.token);
    expect(decoded.userId).toBe('user-cust-1');
    expect(decoded.role).toBe('CUSTOMER');
    expect(decoded.customerId).toBe('cust-1');
    expect(result.user).not.toHaveProperty('passwordHash');
  });

  test('registers a RESTAURANT and issues JWT with restaurantId', async () => {
    mockedRepo.findUserByEmail.mockResolvedValue(null);
    mockedRepo.createUserWithProfile.mockResolvedValue({
      user: {
        id: 'user-rest-1',
        email: 'chef@tomato.dev',
        passwordHash: 'hashed-pw',
        name: 'Chef',
        phone: null,
        role: 'RESTAURANT',
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      customer: null,
      restaurant: {
        id: 'rest-1',
        userId: 'user-rest-1',
        name: 'Spice Kitchen',
        address: 'Janpath',
        lat: 28.61,
        lng: 77.2,
        isOpen: true,
        avgPrepMinutes: 15,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      rider: null,
    });

    const result = await authService.register({
      email: 'chef@tomato.dev',
      password: 'Password123!',
      name: 'Chef',
      role: 'RESTAURANT',
    });

    const decoded = verifyToken(result.token);
    expect(decoded.role).toBe('RESTAURANT');
    expect(decoded.restaurantId).toBe('rest-1');
  });

  test('registers a RIDER and issues JWT with riderId', async () => {
    mockedRepo.findUserByEmail.mockResolvedValue(null);
    mockedRepo.createUserWithProfile.mockResolvedValue({
      user: {
        id: 'user-rider-1',
        email: 'rider@tomato.dev',
        passwordHash: 'hashed-pw',
        name: 'Rider One',
        phone: null,
        role: 'RIDER',
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      customer: null,
      restaurant: null,
      rider: {
        id: 'rider-1',
        userId: 'user-rider-1',
        capacity: 2,
        isAvailable: true,
        vehicleType: 'BIKE',
        lastKnownLat: null,
        lastKnownLng: null,
        lastSeenAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });

    const result = await authService.register({
      email: 'rider@tomato.dev',
      password: 'Password123!',
      name: 'Rider One',
      role: 'RIDER',
      capacity: 2,
    });

    const decoded = verifyToken(result.token);
    expect(decoded.role).toBe('RIDER');
    expect(decoded.riderId).toBe('rider-1');
  });

  test('rejects duplicate email registration with ConflictError (409)', async () => {
    mockedRepo.findUserByEmail.mockResolvedValue({
      id: 'existing-user',
      email: 'alice@tomato.dev',
      passwordHash: 'hashed',
      name: 'Alice',
      phone: null,
      role: 'CUSTOMER',
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      customer: null,
      restaurant: null,
      rider: null,
    });

    await expect(
      authService.register({
        email: 'alice@tomato.dev',
        password: 'Password123!',
        name: 'Alice',
        role: 'CUSTOMER',
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  test('logs in with valid credentials and returns JWT', async () => {
    const passwordHash = await bcrypt.hash('Password123!', 4);
    mockedRepo.findUserByEmail.mockResolvedValue({
      id: 'user-admin-1',
      email: 'admin@tomato.dev',
      passwordHash,
      name: 'Admin',
      phone: null,
      role: 'ADMIN',
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      customer: null,
      restaurant: null,
      rider: null,
    });

    const result = await authService.login({
      email: 'admin@tomato.dev',
      password: 'Password123!',
    });

    const decoded = verifyToken(result.token);
    expect(decoded.role).toBe('ADMIN');
    expect(result.user.id).toBe('user-admin-1');
  });

  test('rejects login with wrong password or inactive user', async () => {
    const passwordHash = await bcrypt.hash('Password123!', 4);
    mockedRepo.findUserByEmail.mockResolvedValue({
      id: 'user-1',
      email: 'alice@tomato.dev',
      passwordHash,
      name: 'Alice',
      phone: null,
      role: 'CUSTOMER',
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      customer: null,
      restaurant: null,
      rider: null,
    });

    await expect(
      authService.login({ email: 'alice@tomato.dev', password: 'WrongPassword!' }),
    ).rejects.toBeInstanceOf(UnauthorizedError);

    mockedRepo.findUserByEmail.mockResolvedValue({
      id: 'user-2',
      email: 'disabled@tomato.dev',
      passwordHash,
      name: 'Disabled',
      phone: null,
      role: 'CUSTOMER',
      isActive: false,
      createdAt: new Date(),
      updatedAt: new Date(),
      customer: null,
      restaurant: null,
      rider: null,
    });

    await expect(
      authService.login({ email: 'disabled@tomato.dev', password: 'Password123!' }),
    ).rejects.toBeInstanceOf(UnauthorizedError);
  });

  test('getMe returns profile or throws NotFoundError', async () => {
    mockedRepo.findUserById.mockResolvedValue(null);
    await expect(authService.getMe('missing-id')).rejects.toBeInstanceOf(NotFoundError);

    mockedRepo.findUserById.mockResolvedValue({
      id: 'user-1',
      email: 'alice@tomato.dev',
      passwordHash: 'secret-hash',
      name: 'Alice',
      phone: '+91-9000000101',
      role: 'CUSTOMER',
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      customer: {
        id: 'cust-1',
        userId: 'user-1',
        defaultAddress: null,
        defaultLat: null,
        defaultLng: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      restaurant: null,
      rider: null,
    });

    const profile = await authService.getMe('user-1');
    expect(profile.id).toBe('user-1');
    expect(profile.customerId).toBe('cust-1');
    expect(profile).not.toHaveProperty('passwordHash');
  });
});
