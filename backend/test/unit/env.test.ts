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

describe('rate-limit and concurrency configuration', () => {
  it('applies the documented defaults', () => {
    const config = parseEnv(validRawEnv());
    assert.equal(config.workerConcurrency, 5);
    assert.deepEqual(config.rateLimits, {
      minDelayBetweenEmailsMs: 2000,
      maxPerSenderPerWindow: 50,
      maxGlobalPerWindow: 0,
      windowMs: 3_600_000,
    });
  });

  it('accepts valid overrides, including the boundary values', () => {
    const config = parseEnv(validRawEnv({
      WORKER_CONCURRENCY: '50',
      MIN_DELAY_BETWEEN_EMAILS_MS: '0',
      MAX_EMAILS_PER_HOUR_PER_SENDER: '100000',
      MAX_EMAILS_PER_HOUR: '1000000',
      RATE_LIMIT_WINDOW_MS: '1000',
    }));
    assert.equal(config.workerConcurrency, 50);
    assert.deepEqual(config.rateLimits, { minDelayBetweenEmailsMs: 0, maxPerSenderPerWindow: 100_000, maxGlobalPerWindow: 1_000_000, windowMs: 1000 });
    const upper = parseEnv(validRawEnv({ WORKER_CONCURRENCY: '1', MIN_DELAY_BETWEEN_EMAILS_MS: '3600000', MAX_EMAILS_PER_HOUR_PER_SENDER: '1', RATE_LIMIT_WINDOW_MS: '86400000' }));
    assert.equal(upper.rateLimits.minDelayBetweenEmailsMs, 3_600_000);
    assert.equal(upper.rateLimits.windowMs, 86_400_000);
  });

  it('rejects out-of-range and non-integer values, naming the variable', () => {
    const cases: Record<string, string> = {
      WORKER_CONCURRENCY: '0',
      MIN_DELAY_BETWEEN_EMAILS_MS: '-1',
      MAX_EMAILS_PER_HOUR_PER_SENDER: '0',
      MAX_EMAILS_PER_HOUR: '1000001',
      RATE_LIMIT_WINDOW_MS: '999',
    };
    for (const [name, value] of Object.entries(cases)) {
      const err = configErrorFor({ [name]: value });
      assert.match(err.message, new RegExp(`${name}:`), name);
    }
    for (const [name, value] of [['WORKER_CONCURRENCY', '51'], ['RATE_LIMIT_WINDOW_MS', '86400001'], ['MIN_DELAY_BETWEEN_EMAILS_MS', '2.5'], ['MAX_EMAILS_PER_HOUR_PER_SENDER', 'lots']] as const) {
      assert.match(configErrorFor({ [name]: value }).message, new RegExp(`${name}:`), `${name}=${value}`);
    }
  });
});

describe('Google OAuth configuration', () => {
  const google = {
    GOOGLE_CLIENT_ID: '1234-abc.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'fake-client-secret-for-tests',
    GOOGLE_CALLBACK_URL: 'http://localhost:4000/api/auth/google/callback',
  };

  it('is disabled when no client id or secret is set (the callback URL alone does not enable it)', () => {
    assert.equal(parseEnv(validRawEnv()).google, null);
    assert.equal(parseEnv(validRawEnv({ GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', GOOGLE_CALLBACK_URL: google.GOOGLE_CALLBACK_URL })).google, null);
  });

  it('is enabled with a complete configuration', () => {
    assert.deepEqual(parseEnv(validRawEnv(google)).google, {
      clientId: google.GOOGLE_CLIENT_ID, clientSecret: google.GOOGLE_CLIENT_SECRET, callbackUrl: google.GOOGLE_CALLBACK_URL,
    });
  });

  it('requires all three values once either credential is set', () => {
    assert.match(configErrorFor({ GOOGLE_CLIENT_ID: google.GOOGLE_CLIENT_ID }).message, /GOOGLE_CLIENT_SECRET: is required when Google login is configured/);
    const onlySecret = configErrorFor({ GOOGLE_CLIENT_SECRET: google.GOOGLE_CLIENT_SECRET });
    assert.match(onlySecret.message, /GOOGLE_CLIENT_ID: is required/);
    assert.match(onlySecret.message, /GOOGLE_CALLBACK_URL: is required/);
  });

  it('rejects malformed values without echoing the secret', () => {
    assert.match(configErrorFor({ ...google, GOOGLE_CLIENT_ID: 'not-a-google-client' }).message, /GOOGLE_CLIENT_ID: must be a Google OAuth client id/);
    assert.match(configErrorFor({ ...google, GOOGLE_CALLBACK_URL: 'localhost:4000/callback' }).message, /GOOGLE_CALLBACK_URL: must be an absolute http\(s\) URL/);
    assert.match(configErrorFor({ ...google, GOOGLE_CALLBACK_URL: 'ftp://localhost/api/auth/google/callback' }).message, /must be an absolute http\(s\) URL/);
    assert.match(configErrorFor({ ...google, GOOGLE_CALLBACK_URL: 'http://localhost:4000/auth/callback' }).message, /must end with the path \/api\/auth\/google\/callback/);
    const err = configErrorFor({ ...google, GOOGLE_CLIENT_ID: 'bad' });
    assert.ok(!err.message.includes(google.GOOGLE_CLIENT_SECRET));
  });

  it('requires an https callback in production', () => {
    assert.match(configErrorFor({ ...google, NODE_ENV: 'production' }).message, /GOOGLE_CALLBACK_URL: must use https in production/);
    const config = parseEnv(validRawEnv({ ...google, NODE_ENV: 'production', GOOGLE_CALLBACK_URL: 'https://demo.example.com/api/auth/google/callback' }));
    assert.equal(config.google?.callbackUrl, 'https://demo.example.com/api/auth/google/callback');
  });
});

describe('Slack OAuth configuration', () => {
  const slack = {
    SLACK_CLIENT_ID: '1111111111.2222222222',
    SLACK_CLIENT_SECRET: 'fake-slack-client-secret-for-tests',
    SLACK_REDIRECT_URL: 'https://example.ngrok-free.dev/api/slack/callback',
  };

  it('is disabled unless a client id or secret is set', () => {
    assert.equal(parseEnv(validRawEnv()).slack, null);
    assert.equal(parseEnv(validRawEnv({ SLACK_REDIRECT_URL: slack.SLACK_REDIRECT_URL })).slack, null);
  });

  it('is enabled with a complete configuration', () => {
    assert.deepEqual(parseEnv(validRawEnv(slack)).slack, { clientId: slack.SLACK_CLIENT_ID, clientSecret: slack.SLACK_CLIENT_SECRET, redirectUrl: slack.SLACK_REDIRECT_URL });
  });

  it('requires all three values, a Slack-shaped client id and an https callback path, without echoing the secret', () => {
    assert.match(configErrorFor({ SLACK_CLIENT_ID: slack.SLACK_CLIENT_ID }).message, /SLACK_CLIENT_SECRET: is required/);
    assert.match(configErrorFor({ SLACK_CLIENT_SECRET: slack.SLACK_CLIENT_SECRET }).message, /SLACK_REDIRECT_URL: is required/);
    assert.match(configErrorFor({ ...slack, SLACK_CLIENT_ID: 'abc' }).message, /SLACK_CLIENT_ID: must be a Slack client id/);
    assert.match(configErrorFor({ ...slack, SLACK_REDIRECT_URL: 'http://localhost:4000/api/slack/callback' }).message, /SLACK_REDIRECT_URL: must use https/);
    assert.match(configErrorFor({ ...slack, SLACK_REDIRECT_URL: 'https://example.ngrok-free.dev/slack' }).message, /must end with the path \/api\/slack\/callback/);
    assert.match(configErrorFor({ ...slack, SLACK_REDIRECT_URL: 'not a url' }).message, /must be an absolute https URL/);
    assert.ok(!configErrorFor({ ...slack, SLACK_CLIENT_ID: 'abc' }).message.includes(slack.SLACK_CLIENT_SECRET));
  });
});

describe('search configuration', () => {
  it('defaults to the "emails" alias and a 2 s sync interval', () => {
    const config = parseEnv(validRawEnv());
    assert.equal(config.elasticsearchIndex, 'emails');
    assert.equal(config.searchSyncIntervalMs, 2000);
  });

  it('rejects index names Elasticsearch would refuse and out-of-range sync intervals', () => {
    assert.match(configErrorFor({ ELASTICSEARCH_INDEX: 'Emails*' }).message, /ELASTICSEARCH_INDEX/);
    assert.match(configErrorFor({ SEARCH_SYNC_INTERVAL_MS: '10' }).message, /SEARCH_SYNC_INTERVAL_MS/);
  });
});
