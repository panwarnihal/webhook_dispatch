import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  DATABASE_SSL: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  RUN_MODE: z.enum(['all', 'api', 'worker']).default('all'),
  PG_POOL_MAX: z.coerce.number().int().min(1).max(50).default(8),
  MAX_CONCURRENCY: z.coerce.number().int().min(1).default(10),
  CLAIM_BATCH: z.coerce.number().int().min(1).default(10),
  POLL_INTERVAL_MS: z.coerce.number().int().min(50).default(500),
  DELIVERY_TIMEOUT_MS: z.coerce.number().int().min(1000).default(15000),
  MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(4),
  RETRY_BASE_DELAY_MS: z.coerce.number().int().min(100).default(1000),
  LEASE_GRACE_MS: z.coerce.number().int().min(1000).default(30000),
  REAPER_INTERVAL_MS: z.coerce.number().int().min(1000).default(30000),
  SHUTDOWN_GRACE_MS: z.coerce.number().int().min(500).default(10000),
  DB_ERROR_BACKOFF_MAX_MS: z.coerce.number().int().min(500).default(10000),
  ERROR_MESSAGE_MAX_CHARS: z.coerce.number().int().min(50).default(500),
  RATE_LIMIT_CAPACITY: z.coerce.number().min(1).default(5),
  RATE_LIMIT_REFILL_PER_SEC: z.coerce.number().positive().default(2),
  MAX_IN_FLIGHT_PER_DOMAIN: z.coerce.number().int().min(1).default(3),
  BODY_LIMIT: z.string().default('100kb'),
  MOCK_MAX_DELAY_MS: z.coerce.number().int().min(0).default(30000),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
    process.exit(1);
  }
  return parsed.data;
}

export const config: AppConfig = loadConfig();