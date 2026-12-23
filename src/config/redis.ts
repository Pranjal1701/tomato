import Redis, { RedisOptions } from 'ioredis';
import { env } from './env';
import { logger } from './logger';

const baseRedisOptions: RedisOptions = {
  maxRetriesPerRequest: null, // Required for BullMQ compatibility
  enableReadyCheck: true,
  lazyConnect: true,
  retryStrategy(times) {
    return Math.min(times * 200, 3000);
  },
};

export function createRedisClient(name: string, options?: RedisOptions): Redis {
  const client = new Redis(env.REDIS_URL, {
    ...baseRedisOptions,
    connectionName: `tomato-${name}`,
    ...options,
  });

  client.on('error', (err) => {
    logger.error({ err, redisClient: name }, 'Redis connection error');
  });

  return client;
}

// Primary command client (GEO, cache, locks, metadata)
export const redis = createRedisClient('main');

// Dedicated Pub/Sub publisher
export const redisPub = createRedisClient('pub');

// Factory for dedicated subscribers (SSE listeners)
export function createRedisSubscriber(name: string): Redis {
  return createRedisClient(`sub-${name}`);
}

// Connection options object for BullMQ Queue/Worker
export function getBullMQConnectionOptions(): RedisOptions {
  const url = new URL(env.REDIS_URL);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username || undefined,
    password: url.password || undefined,
    db: url.pathname ? Number(url.pathname.slice(1) || 0) : 0,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
  };
}

export async function ensureRedisConnected(client: Redis): Promise<void> {
  if (client.status === 'wait') {
    await client.connect();
  }
}

export async function disconnectRedis(): Promise<void> {
  const clients = [redis, redisPub];
  await Promise.all(
    clients.map(async (client) => {
      try {
        if (client.status !== 'end') {
          await client.quit();
        }
      } catch {
        client.disconnect();
      }
    }),
  );
}
