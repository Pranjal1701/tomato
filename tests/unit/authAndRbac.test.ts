import jwt from 'jsonwebtoken';
import { Request, Response } from 'express';
import { authenticate, authorize, signToken, verifyToken } from '../../src/middleware/auth';
import { env } from '../../src/config/env';

describe('JWT Authentication & RBAC Middleware', () => {
  test('signs and verifies JWT payload accurately', () => {
    const token = signToken({
      userId: 'user-1',
      role: 'CUSTOMER',
      email: 'alice@tomato.test',
      customerId: 'cust-1',
    });

    const decoded = verifyToken(token);
    expect(decoded.userId).toBe('user-1');
    expect(decoded.role).toBe('CUSTOMER');
    expect(decoded.customerId).toBe('cust-1');
  });

  test('rejects expired JWT token with TOKEN_EXPIRED', () => {
    const expiredToken = jwt.sign(
      { userId: 'user-1', role: 'CUSTOMER', email: 'alice@tomato.test' },
      env.JWT_SECRET,
      { expiresIn: -10 },
    );

    expect(() => verifyToken(expiredToken)).toThrow(/expired/i);
  });

  test('authorize middleware blocks disallowed roles and permits allowed roles', () => {
    const middleware = authorize('RIDER', 'ADMIN');
    const req = { user: { userId: 'u1', role: 'CUSTOMER', email: 'c@test.com' } } as Request;
    const res = {} as Response;
    const next = jest.fn();

    middleware(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 403 });

    const okReq = { user: { userId: 'u2', role: 'RIDER', email: 'r@test.com' } } as Request;
    const okNext = jest.fn();
    middleware(okReq, res, okNext);
    expect(okNext).toHaveBeenCalledWith();
  });

  test('authenticate middleware rejects missing bearer header', () => {
    const req = { headers: {} } as Request;
    const res = {} as Response;
    const next = jest.fn();

    authenticate(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 401 });
  });
});
