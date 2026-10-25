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
  // The search alias; the concrete indices behind it are named "<alias>-v<n>".
  ELASTICSEARCH_INDEX: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,100}$/, 'must be lowercase letters, digits, "-" or "_"').default('emails'),
  SESSION_SECRET: z.preprocess(
    emptyToUndefined,
    z.string({ error: 'is required' }).min(32, 'must be at least 32 characters'),
  ),
  ENCRYPTION_KEY: z.preprocess(emptyToUndefined, encryptionKey),
  ADMIN_EMAILS: z.string().default(''),
  DEV_LOGIN_ENABLED: z.preprocess(emptyToUndefined, z.stringbool().default(false)),
  OUTBOX_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(2000),
  SEARCH_SYNC_INTERVAL_MS: z.coerce.number().int().min(250).max(300_000).default(2000),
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
  // Google OAuth is enabled when a client id or secret is set; then all three are required.
  GOOGLE_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  GOOGLE_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
  GOOGLE_CALLBACK_URL: z.preprocess(emptyToUndefined, z.string().optional()),
  // Slack OAuth is enabled when a client id or secret is set; then all three are required.
  SLACK_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  SLACK_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
  SLACK_REDIRECT_URL: z.preprocess(emptyToUndefined, z.string().optional()),
}).superRefine((env, ctx) => {
  if (env.SLACK_CLIENT_ID === undefined && env.SLACK_CLIENT_SECRET === undefined) return;
  const problem = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  if (!env.SLACK_CLIENT_ID) problem('SLACK_CLIENT_ID', 'is required when Slack is configured');
  else if (!/^\d+\.\d+$/.test(env.SLACK_CLIENT_ID)) problem('SLACK_CLIENT_ID', 'must be a Slack client id (digits.digits, from Basic Information)');
  if (!env.SLACK_CLIENT_SECRET) problem('SLACK_CLIENT_SECRET', 'is required when Slack is configured');
  if (!env.SLACK_REDIRECT_URL) {
    problem('SLACK_REDIRECT_URL', 'is required when Slack is configured');
    return;
  }
  let redirect: URL;
  try {
    redirect = new URL(env.SLACK_REDIRECT_URL);
  } catch {
    problem('SLACK_REDIRECT_URL', 'must be an absolute https URL');
    return;
  }
  // Slack accepts only HTTPS redirect URLs (in development: the ngrok tunnel).
  if (redirect.protocol !== 'https:') problem('SLACK_REDIRECT_URL', 'must use https (Slack requires it; use the ngrok URL in development)');
  else if (redirect.pathname !== '/api/slack/callback') problem('SLACK_REDIRECT_URL', 'must end with the path /api/slack/callback');
}).superRefine((env, ctx) => {
  if (env.GOOGLE_CLIENT_ID === undefined && env.GOOGLE_CLIENT_SECRET === undefined) return;
  const problem = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  if (!env.GOOGLE_CLIENT_ID) problem('GOOGLE_CLIENT_ID', 'is required when Google login is configured');
  else if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(env.GOOGLE_CLIENT_ID)) {
    problem('GOOGLE_CLIENT_ID', 'must be a Google OAuth client id ending in .apps.googleusercontent.com');
  }
  if (!env.GOOGLE_CLIENT_SECRET) problem('GOOGLE_CLIENT_SECRET', 'is required when Google login is configured');
  if (!env.GOOGLE_CALLBACK_URL) {
    problem('GOOGLE_CALLBACK_URL', 'is required when Google login is configured');
    return;
  }
  let callback: URL;
  try {
    callback = new URL(env.GOOGLE_CALLBACK_URL);
  } catch {
    problem('GOOGLE_CALLBACK_URL', 'must be an absolute http(s) URL');
    return;
  }
  if (callback.protocol !== 'http:' && callback.protocol !== 'https:') problem('GOOGLE_CALLBACK_URL', 'must be an absolute http(s) URL');
  else if (callback.pathname !== '/api/auth/google/callback') problem('GOOGLE_CALLBACK_URL', 'must end with the path /api/auth/google/callback');
  // Production cookies are Secure, so the OAuth round trip must use HTTPS there.
  if (env.NODE_ENV === 'production' && callback.protocol !== 'https:') problem('GOOGLE_CALLBACK_URL', 'must use https in production');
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
  /** How often the worker copies changed emails from PostgreSQL to the Elasticsearch index. */
  searchSyncIntervalMs: number;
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
  /** Google OAuth login; null when not configured (the login routes are then not registered). */
  google: GoogleOAuthConfig | null;
  /** Slack OAuth ("Connect Slack"); null when not configured (the Slack routes are then not registered). */
  slack: SlackOAuthConfig | null;
}

export interface SlackOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUrl: string;
}

export interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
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
    searchSyncIntervalMs: env.SEARCH_SYNC_INTERVAL_MS,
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
    google:
      env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_CALLBACK_URL
        ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, callbackUrl: env.GOOGLE_CALLBACK_URL }
        : null,
    slack:
      env.SLACK_CLIENT_ID && env.SLACK_CLIENT_SECRET && env.SLACK_REDIRECT_URL
        ? { clientId: env.SLACK_CLIENT_ID, clientSecret: env.SLACK_CLIENT_SECRET, redirectUrl: env.SLACK_REDIRECT_URL }
        : null,
  };
}
