// Session-based authentication against the real PostgreSQL session store.
import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import request from 'supertest';
import { createApp } from '../../src/api/app.js';
import { createSessionStore } from '../../src/api/session.js';
import { DEV_USER, SESSION_COOKIE_NAME } from '../../src/config/constants.js';
import { createLogger } from '../../src/lib/logger.js';
import { FakeEnqueuer } from '../helpers/fakes.js';
import { createTestDatabase, integrationConfig, resetDatabase, TEST_ADMIN_EMAIL } from '../helpers/integration.js';

const db = createTestDatabase();
const config = integrationConfig();
const sessionStore = createSessionStore(db.pool, { pruneIntervalSeconds: false });
const ok = async () => 'ok';
const app = createApp({
  config,
  logger: createLogger(config),
  prisma: db.prisma,
  sessionStore,
  health: { postgres: ok, redis: ok, elasticsearch: ok },
  enqueuer: new FakeEnqueuer(),
});

function sessionCookie(res: request.Response): string | undefined {
  const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
  return cookies.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
}

beforeEach(async () => {
  await resetDatabase(db);
  await db.prisma.user.create({ data: { email: DEV_USER.email, name: DEV_USER.name } });
});
after(async () => {
  await sessionStore.close?.();
  await db.close();
});

describe('dev login session flow', () => {
  it('logs in, stores the session in PostgreSQL, serves /api/me, and logs out', async () => {
    const agent = request.agent(app);

    const login = await agent.post('/api/auth/dev-login').send({}).expect(200);
    assert.equal(login.body.user.email, DEV_USER.email);
    assert.equal(login.body.user.isAdmin, false);

    const cookie = sessionCookie(login);
    assert.ok(cookie, 'session cookie was set');
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Lax/i);
    assert.doesNotMatch(cookie, /Secure/i, 'not Secure outside production (plain http://localhost)');
    assert.equal(await db.prisma.session.count(), 1);

    const me = await agent.get('/api/me').expect(200);
    assert.deepEqual(Object.keys(me.body.user).sort(), ['avatarUrl', 'email', 'id', 'isAdmin', 'name']);
    assert.equal(me.body.user.email, DEV_USER.email);

    await agent.post('/api/auth/logout').expect(204);
    assert.equal(await db.prisma.session.count(), 0);
    await agent.get('/api/me').expect(401);
  });

  it('issues a new session id on every login (session fixation defence)', async () => {
    const agent = request.agent(app);
    const first = sessionCookie(await agent.post('/api/auth/dev-login').send({}).expect(200));
    const second = sessionCookie(await agent.post('/api/auth/dev-login').send({}).expect(200));
    assert.ok(first && second);
    assert.notEqual(first.split(';')[0], second.split(';')[0]);
    assert.equal(await db.prisma.session.count(), 1, 'the old session was replaced, not kept');
  });

  it('marks users listed in ADMIN_EMAILS as admins (case-insensitive)', async () => {
    await db.prisma.user.create({ data: { email: TEST_ADMIN_EMAIL, name: 'Admin' } });
    const res = await request(app).post('/api/auth/dev-login').send({ email: TEST_ADMIN_EMAIL.toUpperCase() }).expect(200);
    assert.equal(res.body.user.isAdmin, true);
  });

  it('returns 404 for an unknown user and creates no session', async () => {
    await request(app).post('/api/auth/dev-login').send({ email: 'nobody@test.local' }).expect(404);
    assert.equal(await db.prisma.session.count(), 0);
  });

  it('rejects a session whose user no longer exists', async () => {
    const agent = request.agent(app);
    await agent.post('/api/auth/dev-login').send({}).expect(200);
    await db.prisma.user.delete({ where: { email: DEV_USER.email } });
    const res = await agent.get('/api/me').expect(401);
    assert.equal(res.body.error.code, 'UNAUTHENTICATED');
  });

  it('rejects a forged session cookie', async () => {
    await request(app).get('/api/me').set('Cookie', `${SESSION_COOKIE_NAME}=s%3Aforged.signature`).expect(401);
  });
});
