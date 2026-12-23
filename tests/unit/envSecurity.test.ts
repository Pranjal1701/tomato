jest.mock('dotenv', () => ({
  config: jest.fn(),
}));

describe('Production Environment Security Validation', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  test('rejects short JWT_SECRET in production', () => {
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = 'too-short-secret-123';
    jest.resetModules();

    expect(() => require('../../src/config/env')).toThrow(/32 characters/i);
  });

  test('rejects placeholder JWT_SECRET in production', () => {
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = 'change-me-to-a-long-random-secret-in-production';
    jest.resetModules();

    expect(() => require('../../src/config/env')).toThrow(/placeholder/i);
  });

  test('accepts strong JWT_SECRET in production and defaults ENABLE_EVAL_ENDPOINTS to false', () => {
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = 'a9f3e2c1b4d6e8f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4';
    delete process.env.ENABLE_EVAL_ENDPOINTS;
    jest.resetModules();

    const { env } = require('../../src/config/env');
    expect(env.ENABLE_EVAL_ENDPOINTS).toBe(false);
  });
});
