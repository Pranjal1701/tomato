import { Job, Worker } from 'bullmq';
import { env } from './config/env';
import { logger } from './config/logger';
import { disconnectPrisma, prisma } from './config/prisma';
import { disconnectRedis, ensureRedisConnected, getBullMQConnectionOptions, redis } from './config/redis';
import {
  closeDispatchQueue,
  DISPATCH_QUEUE_NAME,
  DispatchJobData,
} from './modules/dispatch/dispatch.queue';
import { dispatchService } from './modules/dispatch/dispatch.service';
import { ordersService } from './modules/orders/orders.service';
import { riderLocationService } from './modules/riders/riders.location.service';

export function startDispatchWorker(): Worker<DispatchJobData> {
  const worker = new Worker<DispatchJobData>(
    DISPATCH_QUEUE_NAME,
    async (job: Job<DispatchJobData>) => {
      const data = job.data;

      if (data.kind === 'dispatch-order') {
        const result = await dispatchService.dispatchOrder(data.orderId, data.attempt);
        logger.info({ jobId: job.id, ...result }, 'Processed dispatch-order job');
        return result;
      }

      if (data.kind === 'expire-offer') {
        const result = await dispatchService.expireOffer(data.orderId, data.offerId);
        logger.info({ jobId: job.id, ...result }, 'Processed expire-offer job');
        return result;
      }

      throw new Error(`Unknown dispatch job kind: ${String((data as { kind?: unknown }).kind)}`);
    },
    {
      connection: getBullMQConnectionOptions(),
      concurrency: env.DISPATCH_WORKER_CONCURRENCY,
      lockDuration: 30000,
    },
  );

  worker.on('failed', (job, err) => {
    logger.error(
      { jobId: job?.id, name: job?.name, data: job?.data, err },
      'Dispatch worker job failed',
    );
  });

  worker.on('error', (err) => {
    logger.error({ err }, 'Dispatch worker encountered error');
  });

  return worker;
}

async function bootstrap() {
  await prisma.$connect();
  logger.info('Worker connected to PostgreSQL');

  await ensureRedisConnected(redis);
  logger.info('Worker connected to Redis');

  // Startup reconciliation restores Redis active-order sets from PostgreSQL.
  const initialCacheSync = await dispatchService.reconcileActiveOrderCache();
  logger.info({ ...initialCacheSync }, 'Worker reconciled Redis active-order cache on startup');

  const worker = startDispatchWorker();
  logger.info(
    { queue: DISPATCH_QUEUE_NAME, concurrency: env.DISPATCH_WORKER_CONCURRENCY },
    'Tomato dispatch worker started',
  );

  // Periodic recovery sweep guarantees crash safety for overdue offers, stuck READY orders,
  // stale offline riders in Redis GEO, and active-order cache drift.
  const recoveryInterval = setInterval(async () => {
    try {
      const [sweep, pruned, cacheSync] = await Promise.all([
        dispatchService.runRecoverySweep(),
        riderLocationService.pruneOfflineRiders(),
        dispatchService.reconcileActiveOrderCache(),
      ]);
      if (
        sweep.expiredOffers > 0 ||
        sweep.reQueuedOrders > 0 ||
        pruned > 0 ||
        cacheSync.restored > 0 ||
        cacheSync.removed > 0
      ) {
        logger.info(
          { ...sweep, prunedOfflineRiders: pruned, cacheSync },
          'Recovery sweep completed',
        );
      }
    } catch (err) {
      logger.error({ err }, 'Error during dispatch recovery sweep');
    }
  }, 5000);
  recoveryInterval.unref();

  // Periodic indexed cleanup of expired IdempotencyRecord rows.
  const idempotencyCleanupInterval = setInterval(async () => {
    try {
      const deleted = await ordersService.cleanupExpiredIdempotencyRecords();
      if (deleted > 0) {
        logger.info({ deletedIdempotencyRecords: deleted }, 'Cleaned up expired idempotency records');
      }
    } catch (err) {
      logger.error({ err }, 'Error during idempotency record cleanup');
    }
  }, env.IDEMPOTENCY_CLEANUP_INTERVAL_MS);
  idempotencyCleanupInterval.unref();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Graceful shutdown initiated for worker');
    clearInterval(recoveryInterval);
    clearInterval(idempotencyCleanupInterval);

    await Promise.allSettled([
      worker.close(),
      closeDispatchQueue(),
      disconnectRedis(),
      disconnectPrisma(),
    ]);

    logger.info('Dispatch worker shut down cleanly');
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// Only auto-start when executed directly as the worker entrypoint.
if (require.main === module) {
  bootstrap().catch((err) => {
    logger.fatal({ err }, 'Failed to start Tomato dispatch worker');
    process.exit(1);
  });
}
