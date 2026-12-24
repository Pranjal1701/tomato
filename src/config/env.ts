import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const boolString = z
  .string()
  .optional()
  .transform((val) => val === 'true' || val === '1');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  CORS_ORIGIN: z.string().default('*'),

  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgresql://tomato:tomato@localhost:5432/tomato?schema=public'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),

  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
  JWT_EXPIRES_IN: z.string().default('24h'),

  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),

  RIDER_OFFLINE_THRESHOLD_SECONDS: z.coerce.number().int().positive().default(60),
  DISPATCH_SEARCH_RADIUS_KM: z.coerce.number().positive().default(5),
  DISPATCH_MAX_SEARCH_RADIUS_KM: z.coerce.number().positive().default(15),
  DISPATCH_OFFER_TTL_SECONDS: z.coerce.number().int().positive().default(30),
  DISPATCH_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(10),
  DISPATCH_MAX_ATTEMPTS: z.coerce.number().int().positive().default(20),
  DISPATCH_BATCH_MAX_PICKUP_KM: z.coerce.number().positive().default(2),
  DISPATCH_BATCH_MAX_DROPOFF_KM: z.coerce.number().positive().default(3),
  ENABLE_BATCH_DISPATCH: z
    .string()
    .optional()
    .transform((val) => val !== 'false' && val !== '0'),
  RIDER_DEFAULT_SPEED_KMPH: z.coerce.number().positive().default(25),
  DISPATCH_PICKUP_OVERHEAD_MINUTES: z.coerce.number().nonnegative().default(5),

  SSE_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(15000),

  AI_PROVIDER: z.enum(['fallback', 'openai', 'gemini']).default('fallback'),
  OPENAI_API_KEY: z.string().optional().default(''),
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),
  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().default('gemini-1.5-flash'),

  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(300),

  IDEMPOTENCY_RETENTION_HOURS: z.coerce.number().int().positive().default(24),
  IDEMPOTENCY_CLEANUP_INTERVAL_MS: z.coerce.number().int().positive().default(300000),

  ENABLE_EVAL_ENDPOINTS: boolString,
  RUN_EMBEDDED_WORKER: boolString,
});

const WEAK_JWT_SECRETS = new Set([
  'change-me-to-a-long-random-secret-in-production',
  'replace-with-a-32-byte-random-secret',
  'secret',
  'jwt_secret',
  'changeme',
]);

function loadEnv() {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const formatted = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${formatted}`);
  }

  const data = parsed.data;
  if (data.NODE_ENV === 'production') {
    if (data.JWT_SECRET.length < 32) {
      throw new Error(
        'Invalid environment configuration: JWT_SECRET must be at least 32 characters in production',
      );
    }
    if (WEAK_JWT_SECRETS.has(data.JWT_SECRET.toLowerCase())) {
      throw new Error(
        'Invalid environment configuration: JWT_SECRET cannot use a placeholder value in production',
      );
    }
  }

  return data;
}

export const env = loadEnv();
export type Env = typeof env;
