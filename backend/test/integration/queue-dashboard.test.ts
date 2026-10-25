// Bull Board on the real BullMQ queues (Redis test DB 15): access control, live counts, job details,
// and that the dashboard cannot change anything.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, describe, it } from 'node:test';
import { Redis } from 'ioredis';
import request from 'supertest';
import { createEmailQueue, createQueueEnqueuer, emailJobId } from '../../src/queue/email-queue.js';
import { createNotificationQueue } from '../../src/queue/notification-queue.js';
import { FakeEnqueuer } from '../helpers/fakes.js';
import { TEST_ADMIN_EMAIL, createTestApp, createTestDatabase, integrationConfig, resetDatabase, signedInAgent, testRedisUrl } from '../helpers/integration.js';

const BASE = '/api/admin/queues';
const db = createTestDatabase();
const redis = new Redis(testRedisUrl(), { maxRetriesPerRequest: null });
// The same queues the API and worker use (same names, same Redis); nothing here creates new ones.
const emailQueue = createEmailQueue(redis);
const notificationQueue = createNotificationQueue(redis);
const app = createTestApp(db, new FakeEnqueuer(), {}, { dashboardQueues: [emailQueue, notificationQueue] });
const { appOrigin } = integrationConfig();

interface QueueView {
  name: string;
  readOnlyMode: boolean;
  counts: Record<string, number>;
  jobs: { id: string; data: { emailId?: string } }[];
}

beforeEach(async () => {
  await resetDatabase(db);
  await Promise.all([emailQueue.obliterate({ force: true }), notificationQueue.obliterate({ force: true })]); // test DB 15 only
  await db.prisma.user.create({ data: { email: TEST_ADMIN_EMAIL, name: 'Admin' } });
  await db.prisma.user.create({ data: { email: 'user@test.local', name: 'User' } });
});
after(async () => {
  await Promise.all([emailQueue.obliterate({ force: true }), notificationQueue.obliterate({ force: true })]);
  await Promise.all([emailQueue.close(), notificationQueue.close()]);
  redis.disconnect();
  await db.close();
});

async function queues(agent: Awaited<ReturnType<typeof signedInAgent>>, status: string) {
  const res = await agent.get(`${BASE}/api/queues`).query({ activeQueue: 'email-send', status, page: 1, jobsPerPage: 10 }).expect(200);
  const list = res.body.queues as QueueView[];
  return { email: list.find((q) => q.name === 'email-send')!, notifications: list.find((q) => q.name === 'notifications')! };
}

describe('access control', () => {
  it('sends a signed-out browser to the login page and answers API clients with 401', async () => {
    const page = await request(app).get(BASE).set('Accept', 'text/html').expect(302);
    assert.equal(page.headers.location, `${appOrigin}/login`);
    const api = await request(app).get(`${BASE}/api/queues`).set('Accept', 'application/json').expect(401);
    assert.equal(api.body.error.code, 'UNAUTHENTICATED');
  });

  it('refuses signed-in users who are not in ADMIN_EMAILS, without revealing queue contents', async () => {
    await createQueueEnqueuer(emailQueue).enqueue([{ emailId: randomUUID(), sendAt: new Date(Date.now() + 60_000) }]);
    const agent = await signedInAgent(app, 'user@test.local');
    for (const path of [BASE, `${BASE}/api/queues`, `${BASE}/api/redis/stats`]) {
      const res = await agent.get(path).expect(403);
      assert.equal(res.body.error.code, 'FORBIDDEN');
      assert.ok(!JSON.stringify(res.body).includes('emailId'));
    }
  });

  it('serves the dashboard and its assets to an admin, under the API security headers', async () => {
    const agent = await signedInAgent(app, TEST_ADMIN_EMAIL);
    const page = await agent.get(BASE).set('Accept', 'text/html').expect(200);
    assert.match(page.text, /__UI_CONFIG__/);
    assert.match(page.headers['content-security-policy'] ?? '', /script-src 'self'/, 'Helmet CSP still applies');
    const script = /src="(static\/js\/main\.[^"]+\.js)"/.exec(page.text)?.[1];
    assert.ok(script, 'the page references its bundle');
    await agent.get(`${BASE}/${script}`).expect(200).expect('Content-Type', /javascript/);
  });

  it('is not mounted at all when no queues are provided', async () => {
    const plain = createTestApp(db, new FakeEnqueuer());
    await (await signedInAgent(plain, TEST_ADMIN_EMAIL)).get(`${BASE}/api/queues`).expect(404);
  });
});

describe('live queue state', () => {
  it('shows delayed and waiting email jobs with their data, and both queues read-only', async () => {
    const later = randomUUID();
    const now = randomUUID();
    await createQueueEnqueuer(emailQueue).enqueue([
      { emailId: later, sendAt: new Date(Date.now() + 3_600_000) },
      { emailId: now, sendAt: new Date(Date.now() - 1000) },
    ]);
    const agent = await signedInAgent(app, TEST_ADMIN_EMAIL);

    const delayed = await queues(agent, 'delayed');
    assert.equal(delayed.email.counts.delayed, 1);
    assert.equal(delayed.email.counts.waiting, 1);
    assert.deepEqual(delayed.email.jobs.map((j) => j.data.emailId), [later]);
    assert.deepEqual([delayed.email.readOnlyMode, delayed.notifications.readOnlyMode], [true, true]);
    assert.deepEqual((await queues(agent, 'waiting')).email.jobs.map((j) => j.data.emailId), [now]);

    const detail = await agent.get(`${BASE}/api/queues/email-send/${emailJobId(later)}`).expect(200);
    assert.equal(detail.body.job.data.emailId, later);
  });

  it('reflects changes on the next request (live), e.g. a job that completes', async () => {
    const id = randomUUID();
    await createQueueEnqueuer(emailQueue).enqueue([{ emailId: id, sendAt: new Date(Date.now() - 1000) }]);
    const agent = await signedInAgent(app, TEST_ADMIN_EMAIL);
    assert.equal((await queues(agent, 'waiting')).email.counts.waiting, 1);

    // Simulate the worker finishing the job.
    const { Worker } = await import('bullmq');
    const connection = new Redis(testRedisUrl(), { maxRetriesPerRequest: null });
    const worker = new Worker('email-send', async () => 'sent', { connection });
    try {
      for (let i = 0; i < 50 && (await emailQueue.getJobCounts('completed')).completed !== 1; i++) await new Promise((r) => setTimeout(r, 100));
    } finally {
      await worker.close();
      connection.disconnect(); // a connection passed in is not closed by the worker
    }
    const after = await queues(agent, 'completed');
    assert.deepEqual([after.email.counts.waiting, after.email.counts.completed], [0, 1]);
    assert.deepEqual(after.email.jobs.map((j) => j.data.emailId), [id]);
  });
});

describe('read-only', () => {
  it('refuses every action (promote, retry, clean, add, pause, empty, purge), even for an admin from the app origin', async () => {
    const id = randomUUID();
    await createQueueEnqueuer(emailQueue).enqueue([{ emailId: id, sendAt: new Date(Date.now() + 3_600_000) }]);
    const agent = await signedInAgent(app, TEST_ADMIN_EMAIL);
    const actions: [string, string][] = [
      ['put', `${BASE}/api/queues/email-send/${emailJobId(id)}/promote`],
      ['put', `${BASE}/api/queues/email-send/${emailJobId(id)}/clean`],
      ['put', `${BASE}/api/queues/email-send/retry/failed`],
      ['put', `${BASE}/api/queues/email-send/clean/delayed`],
      ['put', `${BASE}/api/queues/email-send/pause`],
      ['put', `${BASE}/api/queues/email-send/empty`],
      ['post', `${BASE}/api/queues/email-send/add`],
      ['post', `${BASE}/api/metrics/history/purge`],
      ['patch', `${BASE}/api/queues/email-send/${emailJobId(id)}/delay`],
    ];
    for (const [method, path] of actions) {
      const res = await agent[method as 'put'](path).set('Origin', appOrigin).send({}).expect(405);
      assert.equal(res.body.error.code, 'READ_ONLY', `${method.toUpperCase()} ${path}`);
    }
    assert.equal(await emailQueue.getJobState(emailJobId(id)), 'delayed', 'the job is untouched');
    assert.equal(await emailQueue.isPaused(), false);
  });
});
