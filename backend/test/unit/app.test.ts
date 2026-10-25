// HTTP-level tests of the app foundation using in-memory fakes (no Docker needed).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import session from 'express-session';
import request from 'supertest';
import { createApp, requestLogSerializers, type AppDependencies } from '../../src/api/app.js';
import type { PrismaClient } from '../../src/lib/database.js';
import { createLogger } from '../../src/lib/logger.js';
import type { HealthDependencies } from '../../src/api/routes/health.js';
import { FakeEnqueuer } from '../helpers/fakes.js';
import { testConfig } from '../helpers/test-env.js';

const up = async () => 'ok';
const down = async () => {
  throw new Error('connect ECONNREFUSED 10.1.2.3:6379');
};

function buildApp(
  options: {
    env?: Record<string, string | undefined>;
    health?: Partial<HealthDependencies>;
    prisma?: unknown;
  } = {},
) {
  const config = testConfig(options.env);
  const deps: AppDependencies = {
    config,
    logger: createLogger(config),
    prisma: (options.prisma ?? {}) as PrismaClient,
    sessionStore: new session.MemoryStore(),
    health: { postgres: up, redis: up, elasticsearch: up, ...options.health },
    enqueuer: new FakeEnqueuer(),
  };
  return createApp(deps);
}

describe('error handling', () => {
  it('returns the standard error body for unknown routes, with the request id', async () => {
    const res = await request(buildApp()).get('/api/nope').expect(404);
    assert.equal(res.body.error.code, 'ROUTE_NOT_FOUND');
    assert.equal(res.body.error.message, 'Route GET /api/nope not found');
    assert.equal(res.body.error.requestId, res.headers['x-request-id']);
    assert.match(res.body.error.requestId, /^[0-9a-f-]{36}$/);
  });

  it('reuses a well-formed incoming X-Request-Id and ignores a malformed one', async () => {
    const app = buildApp();
    const reused = await request(app).get('/api/nope').set('X-Request-Id', 'trace-123');
    assert.equal(reused.headers['x-request-id'], 'trace-123');
    const replaced = await request(app).get('/api/nope').set('X-Request-Id', 'bad id with spaces');
    assert.notEqual(replaced.headers['x-request-id'], 'bad id with spaces');
  });

  it('rejects malformed JSON with 400 INVALID_JSON', async () => {
    const res = await request(buildApp({ env: { DEV_LOGIN_ENABLED: 'true' } }))
      .post('/api/auth/dev-login')
      .set('Content-Type', 'application/json')
      .send('{"email": ')
      .expect(400);
    assert.equal(res.body.error.code, 'INVALID_JSON');
  });

  it('turns validation failures into 400 VALIDATION_ERROR with field details', async () => {
    const res = await request(buildApp({ env: { DEV_LOGIN_ENABLED: 'true' } }))
      .post('/api/auth/dev-login')
      .send({ email: 'not-an-email' })
      .expect(400);
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    assert.deepEqual(res.body.error.details.map((d: { path: string }) => d.path), ['email']);
  });

  it('hides internal error details behind 500 INTERNAL_ERROR', async () => {
    const prisma = {
      user: {
        findUnique: async () => {
          throw new Error('password authentication failed for user "reachinbox"');
        },
      },
    };
    const res = await request(buildApp({ env: { DEV_LOGIN_ENABLED: 'true' }, prisma }))
      .post('/api/auth/dev-login')
      .send({})
      .expect(500);
    assert.equal(res.body.error.code, 'INTERNAL_ERROR');
    assert.equal(res.body.error.message, 'An unexpected error occurred');
    assert.ok(!JSON.stringify(res.body).includes('password'));
  });
});

describe('security middleware', () => {
  it('sets security headers and hides the framework', async () => {
    const res = await request(buildApp()).get('/api/health');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.ok(res.headers['content-security-policy']);
    assert.equal(res.headers['x-powered-by'], undefined);
  });

  it('allows credentialed CORS only for the configured frontend origin', async () => {
    const app = buildApp();
    const allowed = await request(app).get('/api/health').set('Origin', 'http://localhost:5173');
    assert.equal(allowed.headers['access-control-allow-origin'], 'http://localhost:5173');
    assert.equal(allowed.headers['access-control-allow-credentials'], 'true');
    const other = await request(app).get('/api/health').set('Origin', 'https://evil.example');
    assert.equal(other.headers['access-control-allow-origin'], undefined);
  });

  it('blocks state-changing requests from other origins but allows the frontend and non-browser clients', async () => {
    const app = buildApp();
    const blocked = await request(app).post('/api/auth/logout').set('Origin', 'https://evil.example').expect(403);
    assert.equal(blocked.body.error.code, 'ORIGIN_NOT_ALLOWED');
    await request(app).post('/api/auth/logout').set('Origin', 'http://localhost:5173').expect(204);
    await request(app).post('/api/auth/logout').expect(204); // e.g. Postman: no Origin header
  });
});

describe('authentication foundation', () => {
  it('returns 401 from /api/me without a session', async () => {
    const res = await request(buildApp()).get('/api/me').expect(401);
    assert.equal(res.body.error.code, 'UNAUTHENTICATED');
  });

  it('does not expose the dev login route unless enabled outside production', async () => {
    await request(buildApp()).post('/api/auth/dev-login').send({}).expect(404);
    await request(buildApp({ env: { DEV_LOGIN_ENABLED: 'true', NODE_ENV: 'production' } }))
      .post('/api/auth/dev-login')
      .send({})
      .expect(404);
  });
});

describe('GET /api/health', () => {
  it('reports ok when every dependency is up', async () => {
    const res = await request(buildApp()).get('/api/health').expect(200);
    assert.equal(res.body.status, 'ok');
    for (const name of ['postgres', 'redis', 'elasticsearch']) {
      assert.equal(res.body.checks[name].status, 'up');
      assert.equal(typeof res.body.checks[name].latencyMs, 'number');
    }
  });

  it('returns 503 when Redis is down, without leaking error details', async () => {
    const res = await request(buildApp({ health: { redis: down } })).get('/api/health').expect(503);
    assert.equal(res.body.status, 'down');
    assert.equal(res.body.checks.redis.status, 'down');
    assert.ok(!JSON.stringify(res.body).includes('10.1.2.3'));
  });

  it('returns 503 when PostgreSQL is down', async () => {
    const res = await request(buildApp({ health: { postgres: down } })).get('/api/health').expect(503);
    assert.equal(res.body.checks.postgres.status, 'down');
  });

  it('reports degraded (200) when only Elasticsearch is down', async () => {
    const res = await request(buildApp({ health: { elasticsearch: down } })).get('/api/health').expect(200);
    assert.equal(res.body.status, 'degraded');
  });

  it('treats a hanging dependency as down after the probe timeout', async () => {
    const hang = () => new Promise<never>(() => {});
    const res = await request(buildApp({ health: { elasticsearch: hang } })).get('/api/health').expect(200);
    assert.equal(res.body.checks.elasticsearch.status, 'down');
    assert.ok(res.body.checks.elasticsearch.latencyMs >= 1900);
  });
});

describe('Google login routes and dev login in production', () => {
  const google = {
    GOOGLE_CLIENT_ID: '1234-abc.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'fake-client-secret-for-tests',
    GOOGLE_CALLBACK_URL: 'https://demo.example.com/api/auth/google/callback',
  };

  it('does not register the Google routes when Google is not configured', async () => {
    await request(buildApp()).get('/api/auth/google').expect(404);
    await request(buildApp()).get('/api/auth/google/callback?code=x&state=y').expect(404);
  });

  it('in a production configuration: Google login is available, dev login is unreachable even if requested', async () => {
    const app = buildApp({ env: { ...google, NODE_ENV: 'production', DEV_LOGIN_ENABLED: 'true' } });
    await request(app).post('/api/auth/dev-login').send({}).expect(404);
    // Over plain HTTP, Secure cookies are (correctly) not set at all.
    const plain = await request(app).get('/api/auth/google').expect(302);
    assert.equal(plain.headers['set-cookie'], undefined);
    // Production runs behind TLS: the trusted loopback proxy reports https.
    const start = await request(app).get('/api/auth/google').set('X-Forwarded-Proto', 'https').expect(302);
    const location = new URL(start.headers.location as string);
    assert.equal(location.origin + location.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    assert.equal(location.searchParams.get('scope'), 'openid email profile');
    assert.equal(location.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(location.searchParams.get('state'));
    const cookie = ([] as string[]).concat(start.headers['set-cookie'] ?? []).join(';');
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /Secure/i, 'production session cookies are Secure');
    assert.match(cookie, /SameSite=Lax/i);
  });
});

describe('request logging', () => {
  it('drops query strings, which can carry the OAuth authorization code', () => {
    const logged = requestLogSerializers.req({ method: 'GET', url: '/api/auth/google/callback?code=secret-code&state=s', query: { code: 'secret-code' } });
    assert.equal(logged.url, '/api/auth/google/callback');
    assert.equal(logged.query, undefined);
    assert.ok(!JSON.stringify(logged).includes('secret-code'));
  });
});
