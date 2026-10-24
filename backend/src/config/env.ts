import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** Loads the shared root .env file. Variables already present in the environment take precedence. */
export function loadDotenvFile(): void {
  dotenv.config({ path: path.join(repoRoot, '.env'), quiet: true });
}

// Empty values in .env (e.g. `PUBLIC_URL=`) are treated as "not set".
const emptyToUndefined = (value: unknown) => (value === '' ? undefined : value);

const encryptionKey = z.string({ error: 'is required' }).transform((value, ctx) => {
  const key = Buffer.from(value, 'base64');
  const canonical = key.toString('base64').replace(/=+$/, '');
  if (key.length !== 32 || canonical !== value.replace(/=+$/, '')) {
    ctx.addIssue({ code: 'custom', message: 'must be 32 random bytes encoded as base64' });
    return z.NEVER;
  }
  return key;
});

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  APP_ORIGIN: z.url({ protocol: /^https?$/ }),
  PUBLIC_URL: z.preprocess(emptyToUndefined, z.url({ protocol: /^https$/ }).optional()),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  ELASTICSEARCH_URL: z.url({ protocol: /^https?$/ }),
  ELASTICSEARCH_INDEX: z.string().min(1).default('emails'),
  SESSION_SECRET: z.preprocess(
    emptyToUndefined,
    z.string({ error: 'is required' }).min(32, 'must be at least 32 characters'),
  ),
  ENCRYPTION_KEY: z.preprocess(emptyToUndefined, encryptionKey),
  ADMIN_EMAILS: z.string().default(''),
  DEV_LOGIN_ENABLED: z.preprocess(emptyToUndefined, z.stringbool().default(false)),
  OUTBOX_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(2000),
  PROCESSING_LEASE_MS: z.coerce.number().int().min(10_000).max(3_600_000).default(120_000),
  SEND_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  // At least 500 ms so jittered retries stay above the worker's 250 ms early-claim tolerance.
  SEND_BACKOFF_MS: z.coerce.number().int().min(500).max(3_600_000).default(5000),
  RECONCILE_INTERVAL_MS: z.coerce.number().int().min(1000).max(86_400_000).default(300_000),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
  MIN_DELAY_BETWEEN_EMAILS_MS: z.coerce.number().int().min(0).max(3_600_000).default(2000),
  MAX_EMAILS_PER_HOUR_PER_SENDER: z.coerce.number().int().min(1).max(100_000).default(50),
  // 0 disables the global cap; sender and batch limits still apply.
  MAX_EMAILS_PER_HOUR: z.coerce.number().int().min(0).max(1_000_000).default(0),
  // Length of a rate-limit window. One hour in production; shorter only for tests and demos.
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(86_400_000).default(3_600_000),
});

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  isProduction: boolean;
  logLevel: z.infer<typeof envSchema>['LOG_LEVEL'];
  apiPort: number;
  appOrigin: string;
  /** Browser origins allowed to call the API with credentials. */
  allowedOrigins: string[];
  databaseUrl: string;
  redisUrl: string;
  elasticsearchUrl: string;
  elasticsearchIndex: string;
  sessionSecret: string;
  encryptionKey: Buffer;
  adminEmails: ReadonlySet<string>;
  /** Development-only seeded-user login. Always false in production. */
  devLoginEnabled: boolean;
  /** How often the worker's outbox relay looks for jobs that were saved but not yet queued. */
  outboxPollMs: number;
  /** How long a worker's claim on an email (status PROCESSING) is valid. */
  processingLeaseMs: number;
  /** Total SMTP attempts per email for temporary failures (4xx, connection errors). */
  sendMaxAttempts: number;
  /** Base delay for exponential retry backoff. */
  sendBackoffMs: number;
  /** How often the worker re-checks PostgreSQL against Redis (missing jobs, expired claims). */
  reconcileIntervalMs: number;
  /** Jobs each email worker process handles in parallel. */
  workerConcurrency: number;
  rateLimits: RateLimitConfig;
}

export interface RateLimitConfig {
  /** Minimum gap between any two sends from the same sender (all batches). */
  minDelayBetweenEmailsMs: number;
  /** Sends allowed per sender per window (a sender's own `hourly_limit` can only lower it). */
  maxPerSenderPerWindow: number;
  /** Sends allowed across all senders per window; 0 = no global cap. */
  maxGlobalPerWindow: number;
  /** Window length; windows start at multiples of it since the Unix epoch (UTC). */
  windowMs: number;
}

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/** Loads the root .env and validates it; on invalid configuration prints the problems and exits. */
export function loadConfigOrExit(): AppConfig {
  loadDotenvFile();
  try {
    return parseEnv(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
}

/** Validates raw environment variables. Error messages name the variable but never echo its value. */
export function parseEnv(raw: NodeJS.ProcessEnv): AppConfig {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    );
  }
  const env = result.data;
  const origin = (url: string) => new URL(url).origin;
  const isProduction = env.NODE_ENV === 'production';

  return {
    nodeEnv: env.NODE_ENV,
    isProduction,
    logLevel: env.LOG_LEVEL,
    apiPort: env.API_PORT,
    appOrigin: origin(env.APP_ORIGIN),
    allowedOrigins: [origin(env.APP_ORIGIN), ...(env.PUBLIC_URL ? [origin(env.PUBLIC_URL)] : [])],
    databaseUrl: env.DATABASE_URL,
    redisUrl: env.REDIS_URL,
    elasticsearchUrl: env.ELASTICSEARCH_URL,
    elasticsearchIndex: env.ELASTICSEARCH_INDEX,
    sessionSecret: env.SESSION_SECRET,
    encryptionKey: env.ENCRYPTION_KEY,
    adminEmails: new Set(
      env.ADMIN_EMAILS.split(',')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    ),
    devLoginEnabled: env.DEV_LOGIN_ENABLED && !isProduction,
    outboxPollMs: env.OUTBOX_POLL_MS,
    processingLeaseMs: env.PROCESSING_LEASE_MS,
    sendMaxAttempts: env.SEND_MAX_ATTEMPTS,
    sendBackoffMs: env.SEND_BACKOFF_MS,
    reconcileIntervalMs: env.RECONCILE_INTERVAL_MS,
    workerConcurrency: env.WORKER_CONCURRENCY,
    rateLimits: {
      minDelayBetweenEmailsMs: env.MIN_DELAY_BETWEEN_EMAILS_MS,
      maxPerSenderPerWindow: env.MAX_EMAILS_PER_HOUR_PER_SENDER,
      maxGlobalPerWindow: env.MAX_EMAILS_PER_HOUR,
      windowMs: env.RATE_LIMIT_WINDOW_MS,
    },
  };
}
