import { prisma } from '../../src/config/prisma';
import { ensureRedisConnected, redis } from '../../src/config/redis';
import { computeWebhookSignature } from '../../src/modules/payments/webhookSignature';
import { env } from '../../src/config/env';

export async function resetDatabaseAndRedis(): Promise<void> {
  await ensureRedisConnected(redis);
  await redis.flushdb();

  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      "order_status_history",
      "idempotency_records",
      "delivery_assignments",
      "delivery_offers",
      "payment_webhook_events",
      "payments",
      "order_items",
      "orders",
      "rider_locations",
      "menu_items",
      "riders",
      "restaurants",
      "customers",
      "users"
    CASCADE;
  `);
}

export function buildSignedWebhook(
  payload: Record<string, unknown>,
  options?: { secret?: string; timestamp?: number },
): { rawBody: string; signatureHeader: string } {
  const rawBody = JSON.stringify(payload);
  const timestamp = options?.timestamp ?? Math.floor(Date.now() / 1000);
  const secret = options?.secret ?? env.PAYMENT_WEBHOOK_SECRET;
  const sig = computeWebhookSignature(timestamp, rawBody, secret);
  return {
    rawBody,
    signatureHeader: `t=${timestamp},v1=${sig}`,
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
