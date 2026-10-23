import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigError, parseEnv } from '../../src/config/env.js';
import { TEST_ENCRYPTION_KEY, validRawEnv } from '../helpers/test-env.js';

function configErrorFor(overrides: Record<string, string | undefined>): ConfigError {
  try {
    parseEnv(validRawEnv(overrides));
  } catch (err) {
    assert.ok(err instanceof ConfigError, 'expected a ConfigError');
    return err;
  }
  assert.fail('expected parseEnv to throw');
}

describe('parseEnv', () => {
  it('parses a valid environment and applies defaults', () => {
    const config = parseEnv(validRawEnv({ NODE_ENV: undefined, API_PORT: undefined }));
    assert.equal(config.nodeEnv, 'development');
    assert.equal(config.apiPort, 4000);
    assert.equal(config.appOrigin, 'http://localhost:5173');
    assert.deepEqual(config.allowedOrigins, ['http://localhost:5173']);
    assert.equal(config.encryptionKey.length, 32);
    assert.equal(config.devLoginEnabled, false);
  });

  it('adds PUBLIC_URL to the allowed origins and treats an empty value as unset', () => {
    assert.deepEqual(parseEnv(validRawEnv({ PUBLIC_URL: 'https://demo.ngrok-free.app/' })).allowedOrigins, [
      'http://localhost:5173',
      'https://demo.ngrok-free.app',
    ]);
    assert.deepEqual(parseEnv(validRawEnv({ PUBLIC_URL: '' })).allowedOrigins, ['http://localhost:5173']);
  });

  it('normalises ADMIN_EMAILS to a lower-case set', () => {
    const config = parseEnv(validRawEnv({ ADMIN_EMAILS: ' Admin@Example.com, ,ops@example.com ' }));
    assert.deepEqual([...config.adminEmails], ['admin@example.com', 'ops@example.com']);
  });

  it('reports every missing required variable by name', () => {
    const err = configErrorFor({ APP_ORIGIN: undefined, DATABASE_URL: undefined, SESSION_SECRET: '' });
    const joined = err.problems.join('\n');
    assert.match(joined, /APP_ORIGIN/);
    assert.match(joined, /DATABASE_URL/);
    assert.match(joined, /SESSION_SECRET: is required/);
  });

  it('rejects a short session secret without echoing it', () => {
    const err = configErrorFor({ SESSION_SECRET: 'too-short-secret' });
    assert.match(err.message, /SESSION_SECRET: must be at least 32 characters/);
    assert.ok(!err.message.includes('too-short-secret'));
  });

  it('rejects an encryption key that is not 32 bytes of base64', () => {
    for (const bad of [Buffer.alloc(16).toString('base64'), 'not base64!!', `${TEST_ENCRYPTION_KEY}AA`]) {
      const err = configErrorFor({ ENCRYPTION_KEY: bad });
      assert.match(err.message, /ENCRYPTION_KEY: must be 32 random bytes encoded as base64/);
      assert.ok(!err.message.includes(bad));
    }
  });

  it('rejects URLs with the wrong protocol', () => {
    const err = configErrorFor({ DATABASE_URL: 'mysql://u:p@localhost/db', REDIS_URL: 'http://localhost:6380' });
    assert.match(err.message, /DATABASE_URL/);
    assert.match(err.message, /REDIS_URL/);
  });

  it('enables dev login only when requested and never in production', () => {
    assert.equal(parseEnv(validRawEnv({ DEV_LOGIN_ENABLED: 'true' })).devLoginEnabled, true);
    assert.equal(parseEnv(validRawEnv({ DEV_LOGIN_ENABLED: 'false' })).devLoginEnabled, false);
    assert.equal(parseEnv(validRawEnv({ DEV_LOGIN_ENABLED: 'true', NODE_ENV: 'production' })).devLoginEnabled, false);
  });
});
