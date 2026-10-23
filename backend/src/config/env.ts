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
}

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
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
  };
}
