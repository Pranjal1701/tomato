import request from 'supertest';
import { createApp } from '../../src/app';
import { signToken } from '../../src/middleware/auth';
import { authRepository } from '../../src/modules/auth/auth.repository';

jest.mock('../../src/modules/auth/auth.repository', () => ({
  authRepository: {
    findUserByEmail: jest.fn(),
    findUserById: jest.fn(),
    createUserWithProfile: jest.fn(),
  },
}));

const mockedRepo = authRepository as jest.Mocked<typeof authRepository>;

describe('Auth, Validation, Error Handling & Docs HTTP Routes', () => {
  const app = createApp();

  afterEach(() => {
    jest.resetAllMocks();
  });

  test('POST /api/auth/register rejects invalid payload with structured 400 error', async () => {
    const res = await request(app).post('/api/auth/register').send({
      email: 'not-an-email',
      password: '123',
      name: '',
      role: 'ADMIN',
    });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('POST /api/auth/register prevents self-registering as ADMIN', async () => {
    const res = await request(app).post('/api/auth/register').send({
      email: 'attacker@tomato.dev',
      password: 'Password123!',
      name: 'Attacker',
      role: 'ADMIN',
    });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('GET /api/auth/me requires a valid Bearer JWT', async () => {
    const missing = await request(app).get('/api/auth/me');
    expect(missing.status).toBe(401);
    expect(missing.body).toMatchObject({
      success: false,
      error: { code: 'MISSING_TOKEN' },
    });

    const invalid = await request(app)
      .get('/api/auth/me')
      .set('Authorization', 'Bearer not.a.jwt');
    expect(invalid.status).toBe(401);
    expect(invalid.body).toMatchObject({
      success: false,
      error: { code: 'INVALID_TOKEN' },
    });
  });

  test('GET /api/auth/me returns profile for authenticated user', async () => {
    mockedRepo.findUserById.mockResolvedValue({
      id: 'u-1',
      email: 'alice@tomato.dev',
      passwordHash: 'hidden',
      name: 'Alice',
      phone: null,
      role: 'CUSTOMER',
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      customer: {
        id: 'c-1',
        userId: 'u-1',
        defaultAddress: null,
        defaultLat: null,
        defaultLng: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      restaurant: null,
      rider: null,
    });

    const token = signToken({
      userId: 'u-1',
      role: 'CUSTOMER',
      email: 'alice@tomato.dev',
      customerId: 'c-1',
    });

    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.user.id).toBe('u-1');
    expect(res.body.user.customerId).toBe('c-1');
  });

  test('GET /docs.json serves OpenAPI 3.0 specification', async () => {
    const res = await request(app).get('/docs.json');
    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe('3.0.3');
    expect(res.body.info.title).toContain('Tomato');
  });

  test('unknown route returns standardized 404 error', async () => {
    const res = await request(app).get('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('ROUTE_NOT_FOUND');
  });
});
