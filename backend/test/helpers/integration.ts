import session from 'express-session';
import request from 'supertest';
import { createApp, type AppDependencies } from '../../src/api/app.js';
import type { AppConfig } from '../../src/config/env.js';
import { loadDotenvFile, parseEnv } from '../../src/config/env.js';
import { createSecretBox } from '../../src/lib/crypto.js';
import { createDatabase, type Database } from '../../src/lib/database.js';
import { createLogger } from '../../src/lib/logger.js';
import type { EmailEnqueuer } from '../../src/queue/email-queue.js';
import { TEST_ENCRYPTION_KEY, TEST_SESSION_SECRET } from './test-env.js';

export const testSecretBox = createSecretBox(Buffer.from(TEST_ENCRYPTION_KEY, 'base64'));

loadDotenvFile();

export const TEST_ADMIN_EMAIL = 'admin@test.local';

/**
 * Isolated rate-limit settings for tests (never the developer's .env): a small sender gap and
 * generous limits, so tests that are not about limits are not slowed or deferred by them.
 * Rate-limit tests set their own, deliberately small limits.
 */
export const TEST_RATE_LIMIT_ENV = {
  WORKER_CONCURRENCY: '5',
  MIN_DELAY_BETWEEN_EMAILS_MS: '100',
  MAX_EMAILS_PER_HOUR_PER_SENDER: '10000',
  MAX_EMAILS_PER_HOUR: '0',
  RATE_LIMIT_WINDOW_MS: '3600000',
  // Never inherit real Google credentials from the developer's .env; Google tests set fake ones.
  GOOGLE_CLIENT_ID: '',
  GOOGLE_CLIENT_SECRET: '',
  // Same for Slack: tests that need it use a local fake Slack with fake credentials.
  SLACK_CLIENT_ID: '',
  SLACK_CLIENT_SECRET: '',
  // Worker processes started by tests index the TEST database: never into the development alias.
  ELASTICSEARCH_INDEX: 'reachinbox-test-emails',
} as const;

/** Returns TEST_DATABASE_URL, refusing anything that is not clearly a test database. */
export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is not set in the root .env file');
  const dbName = new URL(url).pathname.replace(/^\//, '');
  if (!dbName.endsWith('_test')) {
    throw new Error(`Refusing to run tests against database "${dbName}": its name must end with "_test"`);
  }
  return url;
}

export function testRedisUrl(): string {
  const url = process.env.TEST_REDIS_URL;
  if (!url) throw new Error('TEST_REDIS_URL is not set in the root .env file');
  return url;
}

export function integrationConfig(overrides: Record<string, string> = {}): AppConfig {
  return parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: testDatabaseUrl(),
    REDIS_URL: testRedisUrl(),
    SESSION_SECRET: TEST_SESSION_SECRET,
    ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    ADMIN_EMAILS: TEST_ADMIN_EMAIL,
    DEV_LOGIN_ENABLED: 'true',
    ...TEST_RATE_LIMIT_ENV,
    ...overrides,
  });
}

export function createTestDatabase(): Database {
  return createDatabase(testDatabaseUrl());
}

const TABLES = [
  'email_events',
  'emails',
  'email_batches',
  'rate_limit_events',
  'sender_accounts',
  'slack_connections',
  'outbox',
  'sessions',
  'users',
];

/** Empties every application table. Double-checks the connected database is a test database. */
export async function resetDatabase(db: Database): Promise<void> {
  const [row] = await db.prisma.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
  if (!row?.name.endsWith('_test')) throw new Error(`Refusing to truncate non-test database "${row?.name}"`);
  await db.prisma.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.map((t) => `"${t}"`).join(', ')} RESTART IDENTITY CASCADE`);
}

/** Creates a user with one active Ethereal-style sender (password encrypted with the test key). */
export async function createUserWithSender(db: Database, label: string) {
  const user = await db.prisma.user.create({ data: { email: `${label}@test.local`, name: label } });
  const sender = await createSender(db, user.id, label);
  return { user, sender };
}

export function createSender(
  db: Database,
  userId: string,
  label: string,
  overrides: { active?: boolean; smtpHost?: string; smtpPort?: number } = {},
) {
  return db.prisma.senderAccount.create({
    data: {
      userId,
      displayName: `${label} sender`,
      fromEmail: `${label}.sender@ethereal.email`,
      smtpHost: overrides.smtpHost ?? 'smtp.ethereal.email',
      smtpPort: overrides.smtpPort ?? 587,
      smtpUser: `${label}.sender@ethereal.email`,
      smtpPassEnc: testSecretBox.encrypt(`${label}-smtp-password`),
      active: overrides.active ?? true,
    },
  });
}

/** API app wired to the test database with an in-memory session store. */
export function createTestApp(db: Database, enqueuer: EmailEnqueuer, configOverrides: Record<string, string> = {}, extra: Pick<AppDependencies, 'search' | 'dashboardQueues'> = {}) {
  const config = integrationConfig(configOverrides);
  const ok = async () => 'ok';
  return createApp({
    config,
    logger: createLogger(config),
    prisma: db.prisma,
    sessionStore: new session.MemoryStore(),
    health: { postgres: ok, redis: ok, elasticsearch: ok },
    enqueuer,
    ...extra,
  });
}

/** Returns a supertest agent signed in (via the dev login) as the user with this email. */
export async function signedInAgent(app: Parameters<typeof request.agent>[0], email: string) {
  const agent = request.agent(app);
  await agent.post('/api/auth/dev-login').send({ email }).expect(200);
  return agent;
}

/** Polls until `check` returns a truthy value or the timeout passes. */
export async function waitFor<T>(check: () => Promise<T | null | undefined | false>, timeoutMs = 10_000, intervalMs = 100): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Condition not met within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
