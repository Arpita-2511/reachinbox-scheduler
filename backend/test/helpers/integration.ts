import type { AppConfig } from '../../src/config/env.js';
import { loadDotenvFile, parseEnv } from '../../src/config/env.js';
import { createDatabase, type Database } from '../../src/lib/database.js';
import { TEST_ENCRYPTION_KEY, TEST_SESSION_SECRET } from './test-env.js';

loadDotenvFile();

export const TEST_ADMIN_EMAIL = 'admin@test.local';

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
