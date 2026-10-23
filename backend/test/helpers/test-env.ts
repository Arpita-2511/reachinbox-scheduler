import type { AppConfig } from '../../src/config/env.js';
import { parseEnv } from '../../src/config/env.js';

/** Fixed, obviously fake secrets: unit tests never depend on the developer's .env file. */
export const TEST_SESSION_SECRET = 'test-session-secret-0123456789-abcdefghijklmnop';
export const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

export function validRawEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    APP_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5433/reachinbox_test',
    REDIS_URL: 'redis://127.0.0.1:6380/15',
    ELASTICSEARCH_URL: 'http://127.0.0.1:9200',
    SESSION_SECRET: TEST_SESSION_SECRET,
    ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    ...overrides,
  };
}

export function testConfig(overrides: Record<string, string | undefined> = {}): AppConfig {
  return parseEnv(validRawEnv(overrides));
}
