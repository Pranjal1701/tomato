import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { env } from './config/env';
import { prisma } from './config/prisma';
import { ensureRedisConnected, redis } from './config/redis';
import { requestLogger } from './middleware/requestLogger';
import { apiRateLimiter } from './middleware/rateLimiter';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import authRoutes from './modules/auth/auth.routes';
import catalogRoutes from './modules/catalog/catalog.routes';
import ordersRoutes from './modules/orders/orders.routes';
import trackingRoutes from './modules/tracking/tracking.routes';
import ridersRoutes from './modules/riders/riders.routes';
import paymentsRoutes from './modules/payments/payments.routes';
import supportRoutes from './modules/support/support.routes';
import evalRoutes from './modules/eval/eval.routes';
import dispatchRoutes from './modules/dispatch/dispatch.routes';
import { openApiSpec } from './docs/openapi';

export function createApp() {
  const app = express();

  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: false, // Allows Swagger UI assets at /docs
    }),
  );

  app.use(
    cors({
      origin: env.CORS_ORIGIN === '*' ? true : env.CORS_ORIGIN.split(',').map((s) => s.trim()),
      credentials: true,
    }),
  );

  // Preserve raw HTTP request bytes for HMAC-SHA256 webhook signature verification.
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = Buffer.from(buf);
      },
    }),
  );

  app.use(requestLogger);
  app.use(apiRateLimiter);

  // Health check endpoint verifying PostgreSQL and Redis connectivity.
  app.get('/health', async (_req, res) => {
    const checks: { database: string; redis: string } = {
      database: 'ok',
      redis: 'ok',
    };
    let healthy = true;

    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch {
      checks.database = 'error';
      healthy = false;
    }

    try {
      await ensureRedisConnected(redis);
      const pong = await redis.ping();
      if (pong !== 'PONG') {
        checks.redis = 'error';
        healthy = false;
      }
    } catch {
      checks.redis = 'error';
      healthy = false;
    }

    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      service: 'tomato-api',
      timestamp: new Date().toISOString(),
      checks,
    });
  });

  // OpenAPI / Swagger UI
  app.get('/docs.json', (_req, res) => {
    res.json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  // API routes (exact contract paths)
  app.use('/api/auth', authRoutes);
  app.use('/api', catalogRoutes);
  app.use('/api/orders', ordersRoutes);
  app.use('/api/orders', trackingRoutes);
  app.use('/api/riders', ridersRoutes);
  app.use('/api/payments', paymentsRoutes);
  app.use('/api/support', supportRoutes);
  app.use('/api/dispatch', dispatchRoutes);

  if (env.ENABLE_EVAL_ENDPOINTS) {
    app.use('/api/eval', evalRoutes);
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
