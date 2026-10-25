// Google OAuth login end to end against a local fake Google (no network), the real PostgreSQL
// session store and the test database. Credentials here are fake test values.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import request from 'supertest';
import { createApp } from '../../src/api/app.js';
import { createSessionStore } from '../../src/api/session.js';
import { GoogleLoginRejected, resolveGoogleUser, type GoogleIdentity } from '../../src/auth/google.js';
import { SESSION_COOKIE_NAME } from '../../src/config/constants.js';
import { createLogger } from '../../src/lib/logger.js';
import { FakeEnqueuer } from '../helpers/fakes.js';
import { createTestDatabase, integrationConfig, resetDatabase } from '../helpers/integration.js';

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const CLIENT_SECRET = 'fake-google-client-secret-for-tests';
const db = createTestDatabase();
const { prisma } = db;
const config = integrationConfig({ GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET, GOOGLE_CALLBACK_URL: 'http://localhost:4000/api/auth/google/callback' });
const sessionStore = createSessionStore(db.pool, { pruneIntervalSeconds: false });

/** Fake Google: token and userinfo endpoints. Each test sets the profile and failure modes. */
const fake = {
  profile: {} as Record<string, unknown>,
  failToken: false,
  failUserinfo: false,
  tokenRequests: [] as URLSearchParams[],
};
const googleServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const send = (status: number, json: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    if (req.method === 'POST' && req.url === '/token') {
      const form = new URLSearchParams(body);
      fake.tokenRequests.push(form);
      if (fake.failToken) return send(500, { error: 'server_error' });
      if (form.get('client_id') !== CLIENT_ID || form.get('client_secret') !== CLIENT_SECRET || form.get('code') !== 'good-code' || !form.get('code_verifier')) {
        return send(400, { error: 'invalid_grant' });
      }
      return send(200, { access_token: 'fake-access-token', token_type: 'Bearer', expires_in: 3600 });
    }
    const url = new URL(req.url ?? '/', 'http://fake-google');
    if (req.method === 'GET' && url.pathname === '/userinfo') {
      // Like Google, accept the access token as a Bearer header or an access_token query parameter.
      const token = req.headers.authorization?.replace(/^Bearer /, '') ?? url.searchParams.get('access_token');
      if (fake.failUserinfo || token !== 'fake-access-token') return send(500, { error: 'server_error' });
      return send(200, fake.profile);
    }
    send(404, {});
  });
});

let app: ReturnType<typeof createApp>;

before(async () => {
  await new Promise<void>((resolve) => googleServer.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(googleServer.address() as AddressInfo).port}`;
  const ok = async () => 'ok';
  app = createApp({
    config,
    logger: createLogger(config),
    prisma,
    sessionStore,
    health: { postgres: ok, redis: ok, elasticsearch: ok },
    enqueuer: new FakeEnqueuer(),
    googleEndpoints: { authorizationURL: `${base}/authorize`, tokenURL: `${base}/token`, userProfileURL: `${base}/userinfo` },
  });
});
beforeEach(async () => {
  await resetDatabase(db);
  Object.assign(fake, { profile: {}, failToken: false, failUserinfo: false, tokenRequests: [] });
});
after(async () => {
  await new Promise<void>((resolve) => googleServer.close(() => resolve()));
  await sessionStore.close?.();
  await db.close();
});

const googleProfile = (overrides: Record<string, unknown> = {}) => ({
  sub: 'google-sub-1', email: 'Ada@Example.com', email_verified: true, name: 'Ada Lovelace', picture: 'https://lh3.googleusercontent.com/a/ada', ...overrides,
});
const sessionCookie = (res: request.Response) =>
  ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`))?.split(';')[0];

/** Runs the browser side of the flow: start → (Google) → callback. */
async function signInWithGoogle(agent: ReturnType<typeof request.agent>, profile: Record<string, unknown>, callback: (state: string) => string = (s) => `code=good-code&state=${s}`) {
  fake.profile = profile;
  const start = await agent.get('/api/auth/google').expect(302);
  const authorize = new URL(start.headers.location as string);
  const state = authorize.searchParams.get('state')!;
  const cb = await agent.get(`/api/auth/google/callback?${callback(state)}`).expect(302);
  return { start, authorize, state, cb };
}

describe('Google sign-in flow', () => {
  it('creates a new user, starts a fresh session and redirects to the app', async () => {
    const agent = request.agent(app);
    const { start, authorize, cb } = await signInWithGoogle(agent, googleProfile());

    assert.equal(authorize.searchParams.get('client_id'), CLIENT_ID);
    assert.equal(authorize.searchParams.get('redirect_uri'), 'http://localhost:4000/api/auth/google/callback');
    assert.equal(authorize.searchParams.get('scope'), 'openid email profile');
    assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(authorize.searchParams.get('code_challenge'));
    assert.ok(fake.tokenRequests[0]?.get('code_verifier'), 'PKCE verifier sent to the token endpoint');

    assert.equal(cb.headers.location, `${config.appOrigin}/`);
    const before = sessionCookie(start);
    const afterLogin = sessionCookie(cb);
    assert.ok(before && afterLogin);
    assert.notEqual(afterLogin, before, 'login issued a new session id (session fixation defence)');

    const me = await agent.get('/api/me').expect(200);
    assert.deepEqual(me.body.user, {
      id: me.body.user.id, email: 'ada@example.com', name: 'Ada Lovelace', avatarUrl: 'https://lh3.googleusercontent.com/a/ada', isAdmin: false,
    });
    const users = await prisma.user.findMany();
    assert.deepEqual(users.map((u) => [u.googleSub, u.email]), [['google-sub-1', 'ada@example.com']]);
    assert.equal(await prisma.session.count(), 1, 'the pre-login session was replaced, not kept');
  });

  it('signs a returning user into the same account and refreshes name and avatar', async () => {
    await signInWithGoogle(request.agent(app), googleProfile());
    const agent = request.agent(app);
    await signInWithGoogle(agent, googleProfile({ name: 'Ada King', picture: 'https://lh3.googleusercontent.com/a/new' }));
    const me = await agent.get('/api/me').expect(200);
    assert.equal(me.body.user.name, 'Ada King');
    assert.equal(me.body.user.avatarUrl, 'https://lh3.googleusercontent.com/a/new');
    assert.equal(await prisma.user.count(), 1);
  });

  it('links an existing account without a Google subject when the email is verified', async () => {
    const existing = await prisma.user.create({ data: { email: 'ada@example.com', name: 'Dev Ada' } });
    const agent = request.agent(app);
    await signInWithGoogle(agent, googleProfile());
    const me = await agent.get('/api/me').expect(200);
    assert.equal(me.body.user.id, existing.id);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: existing.id } })).googleSub, 'google-sub-1');
    assert.equal(await prisma.user.count(), 1);
  });

  it('refuses an unverified or unconfirmed email: no account created, none linked, no session', async () => {
    const existing = await prisma.user.create({ data: { email: 'ada@example.com', name: 'Dev Ada' } });
    for (const claim of [false, undefined, 'true']) {
      const agent = request.agent(app);
      const { cb } = await signInWithGoogle(agent, googleProfile({ sub: `sub-${String(claim)}`, email_verified: claim }));
      assert.equal(cb.headers.location, `${config.appOrigin}/login?error=login_failed`, `email_verified=${String(claim)}`);
      await agent.get('/api/me').expect(401);
    }
    const unverifiedNew = request.agent(app);
    const { cb } = await signInWithGoogle(unverifiedNew, googleProfile({ sub: 'sub-new', email: 'new@example.com', email_verified: false }));
    assert.equal(cb.headers.location, `${config.appOrigin}/login?error=login_failed`);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: existing.id } })).googleSub, null, 'not linked');
    assert.equal(await prisma.user.count(), 1, 'no account created');
  });

  it('refuses an email whose account is linked to a different Google subject, revealing nothing', async () => {
    const owner = await prisma.user.create({ data: { email: 'ada@example.com', name: 'Ada', googleSub: 'other-sub' } });
    const agent = request.agent(app);
    const { cb } = await signInWithGoogle(agent, googleProfile({ sub: 'attacker-sub' }));
    assert.equal(cb.headers.location, `${config.appOrigin}/login?error=login_failed`, 'same generic outcome as any failure');
    assert.ok(!JSON.stringify(cb.headers).includes('ada@example.com'));
    await agent.get('/api/me').expect(401);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: owner.id } })).googleSub, 'other-sub');
    assert.equal(await prisma.user.count(), 1);
  });

  it('logout ends the Google session', async () => {
    const agent = request.agent(app);
    await signInWithGoogle(agent, googleProfile());
    await agent.post('/api/auth/logout').expect(204);
    await agent.get('/api/me').expect(401);
    await agent.get('/api/batches').expect(401);
  });
});

describe('callback failures', () => {
  const expectFailure = async (agent: ReturnType<typeof request.agent>, path: string, code = 'login_failed') => {
    const res = await agent.get(path).expect(302);
    assert.equal(res.headers.location, `${config.appOrigin}/login?error=${code}`);
    await agent.get('/api/me').expect(401);
  };

  it('the user cancelling at Google', async () => {
    const agent = request.agent(app);
    await agent.get('/api/auth/google').expect(302);
    await expectFailure(agent, '/api/auth/google/callback?error=access_denied', 'access_denied');
  });

  it('a callback without a started login, or with a tampered or replayed state', async () => {
    await expectFailure(request.agent(app), '/api/auth/google/callback?code=good-code&state=made-up');
    const tampered = request.agent(app);
    await tampered.get('/api/auth/google').expect(302);
    await expectFailure(tampered, '/api/auth/google/callback?code=good-code&state=tampered');

    const replay = request.agent(app);
    const { state } = await signInWithGoogle(replay, googleProfile());
    await replay.post('/api/auth/logout').expect(204);
    await expectFailure(replay, `/api/auth/google/callback?code=good-code&state=${state}`);
    assert.equal(fake.tokenRequests.length, 1, 'a rejected state never reaches the token endpoint');
  });

  it('a state from another browser session is not accepted', async () => {
    const victim = request.agent(app);
    const start = await victim.get('/api/auth/google').expect(302);
    const state = new URL(start.headers.location as string).searchParams.get('state')!;
    await expectFailure(request.agent(app), `/api/auth/google/callback?code=good-code&state=${state}`);
  });

  it('Google failing to exchange the code or to return the profile', async () => {
    fake.failToken = true;
    const a = request.agent(app);
    const { cb } = await signInWithGoogle(a, googleProfile());
    assert.equal(cb.headers.location, `${config.appOrigin}/login?error=login_failed`);
    fake.failToken = false;
    fake.failUserinfo = true;
    const b = request.agent(app);
    const second = await signInWithGoogle(b, googleProfile());
    assert.equal(second.cb.headers.location, `${config.appOrigin}/login?error=login_failed`);
    await b.get('/api/me').expect(401);
    assert.equal(await prisma.user.count(), 0);
  });

  it('a wrong authorization code', async () => {
    const agent = request.agent(app);
    const { cb } = await signInWithGoogle(agent, googleProfile(), (s) => `code=wrong-code&state=${s}`);
    assert.equal(cb.headers.location, `${config.appOrigin}/login?error=login_failed`);
  });
});

describe('account resolution under concurrency', () => {
  const identity: GoogleIdentity = { sub: 'sub-race', email: 'race@example.com', emailVerified: true, name: 'Race', avatarUrl: null };

  it('concurrent first logins for the same Google account create one user', async () => {
    const users = await Promise.all(Array.from({ length: 6 }, () => resolveGoogleUser(prisma, identity)));
    assert.equal(new Set(users.map((u) => u.id)).size, 1);
    assert.equal(await prisma.user.count(), 1);
  });

  it('concurrent logins linking the same existing account link it once', async () => {
    const existing = await prisma.user.create({ data: { email: 'race@example.com', name: 'Existing' } });
    const users = await Promise.all(Array.from({ length: 6 }, () => resolveGoogleUser(prisma, identity)));
    assert.ok(users.every((u) => u.id === existing.id));
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: existing.id } })).googleSub, 'sub-race');
  });

  it('two different Google accounts racing for one email: one wins, the other is refused', async () => {
    const results = await Promise.allSettled([
      resolveGoogleUser(prisma, { ...identity, sub: 'sub-a' }),
      resolveGoogleUser(prisma, { ...identity, sub: 'sub-b' }),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    assert.ok(refused.reason instanceof GoogleLoginRejected && refused.reason.reason === 'account_conflict');
    assert.equal(await prisma.user.count(), 1);
  });
});

describe('without Google configured', () => {
  it('the login routes do not exist and protected APIs still require a session', async () => {
    const plainConfig = integrationConfig();
    const ok = async () => 'ok';
    const plain = createApp({ config: plainConfig, logger: createLogger(plainConfig), prisma, sessionStore, health: { postgres: ok, redis: ok, elasticsearch: ok }, enqueuer: new FakeEnqueuer() });
    await request(plain).get('/api/auth/google').expect(404);
    await request(plain).get('/api/me').expect(401);
    await request(plain).get('/api/batches').expect(401);
  });
});
