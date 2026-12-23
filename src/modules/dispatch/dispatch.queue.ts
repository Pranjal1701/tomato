import { Queue } from 'bullmq';
import { getBullMQConnectionOptions } from '../../config/redis';
import { env } from '../../config/env';
import { logger } from '../../config/logger';

export const DISPATCH_QUEUE_NAME = 'tomato-dispatch';

export type DispatchJobData =
  | {
      kind: 'dispatch-order';
      orderId: string;
      attempt: number;
    }
  | {
      kind: 'expire-offer';
      orderId: string;
      offerId: string;
    };

let dispatchQueueInstance: Queue<DispatchJobData> | null = null;

export function getDispatchQueue(): Queue<DispatchJobData> {
  if (!dispatchQueueInstance) {
    dispatchQueueInstance = new Queue<DispatchJobData>(DISPATCH_QUEUE_NAME, {
      connection: getBullMQConnectionOptions(),
      defaultJobOptions: {
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 1000,
        },
        removeOnComplete: 1000,
        removeOnFail: 2000,
      },
    });
  }
  return dispatchQueueInstance;
}

/**
 * Enqueues an asynchronous dispatch job for an order that just became READY.
 * Uses a deterministic jobId so duplicate requests or retries never enqueue duplicate initial jobs.
 */
export async function enqueueOrderDispatch(orderId: string, attempt = 1, delayMs = 0): Promise<void> {
  const queue = getDispatchQueue();
  const jobId = `dispatch-${orderId}-attempt-${attempt}`;
  await queue.add(
    'dispatch-order',
    { kind: 'dispatch-order', orderId, attempt },
    {
      jobId,
      delay: delayMs,
    },
  );
  logger.info({ orderId, attempt, jobId, delayMs }, 'Enqueued order dispatch job');
}

/**
 * Schedules an offer-expiry job to fire after the configured TTL (default 30s).
 */
export async function enqueueOfferExpiry(
  orderId: string,
  offerId: string,
  ttlSeconds = env.DISPATCH_OFFER_TTL_SECONDS,
): Promise<void> {
  const queue = getDispatchQueue();
  const jobId = `expire-offer-${offerId}`;
  await queue.add(
    'expire-offer',
    { kind: 'expire-offer', orderId, offerId },
    {
      jobId,
      delay: ttlSeconds * 1000,
    },
  );
  logger.debug({ orderId, offerId, ttlSeconds }, 'Enqueued offer expiry job');
}

export async function closeDispatchQueue(): Promise<void> {
  if (dispatchQueueInstance) {
    await dispatchQueueInstance.close();
    dispatchQueueInstance = null;
  }
}
