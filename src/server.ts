import { env } from './config/env';
import { logger } from './config/logger';
import { disconnectPrisma, prisma } from './config/prisma';
import { disconnectRedis, ensureRedisConnected, redis } from './config/redis';
import { closeDispatchQueue } from './modules/dispatch/dispatch.queue';
import { dispatchService } from './modules/dispatch/dispatch.service';
import { createApp } from './app';

async function bootstrap() {
  await prisma.$connect();
  logger.info('Connected to PostgreSQL');

  await ensureRedisConnected(redis);
  logger.info('Connected to Redis');

  // Rebuild any missing Redis active-order entries from PostgreSQL before accepting traffic
  // so SSE location fan-out stays consistent after crashes or Redis restarts.
  const cacheSync = await dispatchService.reconcileActiveOrderCache();
  logger.info({ ...cacheSync }, 'Reconciled Redis active-order cache from PostgreSQL');

  const app = createApp();
  const server = app.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        nodeEnv: env.NODE_ENV,
        evalEndpoints: env.ENABLE_EVAL_ENDPOINTS,
      },
      `Tomato API listening on http://localhost:${env.PORT}`,
    );
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Graceful shutdown initiated for API server');

    server.close(async () => {
      await Promise.allSettled([closeDispatchQueue(), disconnectRedis(), disconnectPrisma()]);
      logger.info('API server shut down cleanly');
      process.exit(0);
    });

    setTimeout(() => {
      logger.error('Forced exit after shutdown timeout');
      process.exit(1);
    }, 10000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  logger.fatal({ err }, 'Failed to start Tomato API server');
  process.exit(1);
});
