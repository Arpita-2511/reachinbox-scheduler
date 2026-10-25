// POST/GET scheduling endpoints against the real test database, with a recording fake enqueuer.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, describe, it } from 'node:test';
import request from 'supertest';
import { FakeEnqueuer } from '../helpers/fakes.js';
import {
  createSender,
  createTestApp,
  createTestDatabase,
  createUserWithSender,
  resetDatabase,
  signedInAgent,
} from '../helpers/integration.js';

const db = createTestDatabase();
const { prisma } = db;
let enqueuer: FakeEnqueuer;
let app: ReturnType<typeof createTestApp>;
let alice: Awaited<ReturnType<typeof createUserWithSender>>;
let bob: Awaited<ReturnType<typeof createUserWithSender>>;

const inFiveMinutes = () => new Date(Date.now() + 5 * 60_000).toISOString();
const validBody = () => ({
  recipients: ['lead1@example.com', ' Lead2@Example.com '],
  subject: 'Quick question',
  body: 'Hi there, are you free next week?',
  scheduledAt: inFiveMinutes(),
});

beforeEach(async () => {
  await resetDatabase(db);
  enqueuer = new FakeEnqueuer();
  app = createTestApp(db, enqueuer);
  alice = await createUserWithSender(db, 'alice');
  bob = await createUserWithSender(db, 'bob');
});
after(async () => {
  await db.close();
});

describe('POST /api/batches', () => {
  it('persists the batch, one email per recipient, events and outbox rows, then enqueues delayed jobs', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    const body = validBody();
    const res = await agent.post('/api/batches').send(body).expect(201);
    const { batch } = res.body;

    assert.equal(res.headers.location, `/api/batches/${batch.id}`);
    assert.equal(batch.subject, 'Quick question');
    assert.equal(batch.recipientCount, 2);
    assert.equal(batch.sender.id, alice.sender.id);
    assert.equal(batch.statusCounts.SCHEDULED, 2);
    assert.deepEqual(batch.emails.map((e: { toEmail: string }) => e.toEmail), ['lead1@example.com', 'lead2@example.com']);
    // Planned one gap apart in recipient order (default gap = the sender-wide minimum, 100 ms in tests).
    const start = Date.parse(body.scheduledAt);
    assert.equal(batch.delayBetweenMs, 100);
    assert.equal(batch.hourlyLimit, 10000, 'defaults to the sender limit');
    assert.ok(batch.emails.every((e: { status: string }) => e.status === 'SCHEDULED'));
    assert.deepEqual(batch.emails.map((e: { scheduledAt: string }) => Date.parse(e.scheduledAt) - start), [0, 100]);

    assert.equal(await prisma.emailBatch.count(), 1);
    assert.equal(await prisma.email.count({ where: { status: 'SCHEDULED' } }), 2);
    assert.equal(await prisma.emailEvent.count({ where: { type: 'scheduled' } }), 2);
    assert.equal(await prisma.outboxMessage.count({ where: { publishedAt: { not: null } } }), 2);

    const emailIds = batch.emails.map((e: { id: string }) => e.id).sort();
    assert.deepEqual(enqueuer.jobs.map((j) => j.emailId).sort(), emailIds);
    const plannedById = new Map(batch.emails.map((e: { id: string; scheduledAt: string }) => [e.id, Date.parse(e.scheduledAt)]));
    assert.ok(enqueuer.jobs.every((j) => j.sendAt.getTime() === plannedById.get(j.emailId)), 'each job delayed to its own planned time');
  });

  it('requires authentication', async () => {
    const res = await request(app).post('/api/batches').send(validBody()).expect(401);
    assert.equal(res.body.error.code, 'UNAUTHENTICATED');
  });

  it('rejects invalid input with field details and persists nothing', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    const res = await agent
      .post('/api/batches')
      .send({ recipients: ['ok@example.com', 'bad', 'OK@example.com'], subject: ' ', body: '', scheduledAt: '2020-01-01T00:00:00Z' })
      .expect(400);
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    assert.deepEqual(res.body.error.details.map((d: { path: string }) => d.path).sort(), [
      'body',
      'recipients.1',
      'recipients.2',
      'scheduledAt',
      'subject',
    ]);
    await agent.post('/api/batches').send({ ...validBody(), scheduledAt: 'next tuesday' }).expect(400);
    await agent.post('/api/batches').send({}).expect(400);
    assert.equal(await prisma.emailBatch.count(), 0);
    assert.equal(await prisma.outboxMessage.count(), 0);
    assert.equal(enqueuer.calls.length, 0);
  });

  it("returns 404 for another user's sender and 409 for an inactive one", async () => {
    const agent = await signedInAgent(app, alice.user.email);
    await agent.post('/api/batches').send({ ...validBody(), senderId: bob.sender.id }).expect(404);
    const inactive = await createSender(db, alice.user.id, 'alice-old', { active: false });
    const res = await agent.post('/api/batches').send({ ...validBody(), senderId: inactive.id }).expect(409);
    assert.equal(res.body.error.code, 'SENDER_INACTIVE');
  });

  it('requires a sender to exist, and senderId when several are active', async () => {
    const carol = await prisma.user.create({ data: { email: 'carol@test.local', name: 'carol' } });
    const carolAgent = await signedInAgent(app, carol.email);
    const none = await carolAgent.post('/api/batches').send(validBody()).expect(409);
    assert.equal(none.body.error.code, 'NO_SENDER');

    const second = await createSender(db, alice.user.id, 'alice-second');
    const agent = await signedInAgent(app, alice.user.email);
    const ambiguous = await agent.post('/api/batches').send(validBody()).expect(400);
    assert.equal(ambiguous.body.error.code, 'SENDER_REQUIRED');
    const chosen = await agent.post('/api/batches').send({ ...validBody(), senderId: second.id }).expect(201);
    assert.equal(chosen.body.batch.sender.id, second.id);
  });

  it('still returns 201 when Redis is unavailable, leaving outbox rows for the relay', async () => {
    enqueuer.failWith = new Error('Connection is closed');
    const agent = await signedInAgent(app, alice.user.email);
    await agent.post('/api/batches').send(validBody()).expect(201);
    assert.equal(await prisma.email.count(), 2);
    assert.equal(await prisma.outboxMessage.count({ where: { publishedAt: null } }), 2);
  });
});

describe('idempotency', () => {
  it('replays a batch created by an earlier version (stored delay 0) when the delay is omitted', async () => {
    const body = validBody();
    const legacy = await prisma.emailBatch.create({
      data: {
        userId: alice.user.id, senderId: alice.sender.id, subject: body.subject, body: body.body,
        startAt: new Date(body.scheduledAt), delayBetweenMs: 0, hourlyLimit: 0, recipientCount: 2, idempotencyKey: 'legacy-1',
      },
    });
    await prisma.email.createMany({
      data: ['lead1@example.com', 'lead2@example.com'].map((toEmail) => ({
        batchId: legacy.id, userId: alice.user.id, senderId: alice.sender.id, toEmail, scheduledAt: new Date(body.scheduledAt),
      })),
    });
    const agent = await signedInAgent(app, alice.user.email);
    const replay = await agent.post('/api/batches').set('Idempotency-Key', 'legacy-1').send(body).expect(200);
    assert.equal(replay.body.batch.id, legacy.id);
    assert.equal(await prisma.emailBatch.count(), 1, 'no second batch created');
    assert.equal(enqueuer.calls.length, 0, 'nothing re-enqueued');
  });

  it('replays with the delay omitted after MIN_DELAY_BETWEEN_EMAILS_MS changed, and still detects a changed explicit delay', async () => {
    const body = validBody();
    const created = await (await signedInAgent(app, alice.user.email)).post('/api/batches').set('Idempotency-Key', 'cfg-1').send(body).expect(201);
    assert.equal(created.body.batch.delayBetweenMs, 100, 'stored with the minimum at creation time');

    const laterApp = createTestApp(db, enqueuer, { MIN_DELAY_BETWEEN_EMAILS_MS: '300' }); // configuration changed
    const agent = await signedInAgent(laterApp, alice.user.email);
    const replay = await agent.post('/api/batches').set('Idempotency-Key', 'cfg-1').send(body).expect(200);
    assert.equal(replay.body.batch.id, created.body.batch.id);

    // An explicitly supplied delay is still compared.
    const explicit = await agent.post('/api/batches').set('Idempotency-Key', 'cfg-2').send({ ...body, delayBetweenMs: 5000 }).expect(201);
    const sameExplicit = await (await signedInAgent(createTestApp(db, enqueuer, { MIN_DELAY_BETWEEN_EMAILS_MS: '1000' }), alice.user.email))
      .post('/api/batches').set('Idempotency-Key', 'cfg-2').send({ ...body, delayBetweenMs: 5000 }).expect(200);
    assert.equal(sameExplicit.body.batch.id, explicit.body.batch.id);
    const changed = await agent.post('/api/batches').set('Idempotency-Key', 'cfg-2').send({ ...body, delayBetweenMs: 6000 }).expect(409);
    assert.equal(changed.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
    assert.equal(await prisma.emailBatch.count(), 2);
  });

  it('returns the original batch (200) when the same Idempotency-Key is repeated', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    const body = validBody();
    const first = await agent.post('/api/batches').set('Idempotency-Key', 'compose-1').send(body).expect(201);
    const second = await agent.post('/api/batches').set('Idempotency-Key', 'compose-1').send(body).expect(200);
    assert.equal(second.body.batch.id, first.body.batch.id);
    assert.equal(await prisma.emailBatch.count(), 1);
    assert.equal(await prisma.email.count(), 2);
    assert.equal(enqueuer.calls.length, 1, 'jobs were enqueued only once');
  });

  it('rejects reuse of a key for a different request with 409', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    const body = validBody();
    await agent.post('/api/batches').set('Idempotency-Key', 'compose-1').send(body).expect(201);
    const res = await agent.post('/api/batches').set('Idempotency-Key', 'compose-1').send({ ...body, subject: 'Different' }).expect(409);
    assert.equal(res.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
  });

  it('creates exactly one batch when identical requests race', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    const body = validBody();
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => agent.post('/api/batches').set('Idempotency-Key', 'race-1').send(body)),
    );
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 200, 200, 200, 201]);
    assert.equal(new Set(responses.map((r) => r.body.batch.id)).size, 1);
    assert.equal(await prisma.emailBatch.count(), 1);
    assert.equal(await prisma.email.count(), 2);
  });

  it('scopes keys per user and validates their format', async () => {
    const body = validBody();
    await (await signedInAgent(app, alice.user.email)).post('/api/batches').set('Idempotency-Key', 'shared').send(body).expect(201);
    await (await signedInAgent(app, bob.user.email)).post('/api/batches').set('Idempotency-Key', 'shared').send(body).expect(201);
    const res = await (await signedInAgent(app, alice.user.email)).post('/api/batches').set('Idempotency-Key', 'has spaces').send(body).expect(400);
    assert.equal(res.body.error.details[0].path, 'Idempotency-Key');
  });
});

describe('reading batches, emails and senders', () => {
  it('shows a batch to its owner only', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    const { batch } = (await agent.post('/api/batches').send(validBody()).expect(201)).body;
    const own = await agent.get(`/api/batches/${batch.id}`).expect(200);
    assert.equal(own.body.batch.emails.length, 2);

    const bobAgent = await signedInAgent(app, bob.user.email);
    await bobAgent.get(`/api/batches/${batch.id}`).expect(404);
    await agent.get('/api/batches/not-a-uuid').expect(404);
    await agent.get(`/api/batches/${randomUUID()}`).expect(404);
  });

  it('lists batches newest first with status counts and pagination', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    for (const subject of ['First', 'Second', 'Third']) {
      await agent.post('/api/batches').send({ ...validBody(), subject }).expect(201);
    }
    const page = await agent.get('/api/batches?page=1&pageSize=2').expect(200);
    assert.equal(page.body.total, 3);
    assert.deepEqual(page.body.items.map((b: { subject: string }) => b.subject), ['Third', 'Second']);
    assert.equal(page.body.items[0].statusCounts.SCHEDULED, 2);
    const bobList = await (await signedInAgent(app, bob.user.email)).get('/api/batches').expect(200);
    assert.equal(bobList.body.total, 0);
  });

  it('filters emails by status and shows one email with its event history', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    const { batch } = (await agent.post('/api/batches').send(validBody()).expect(201)).body;
    await prisma.email.update({ where: { id: batch.emails[0].id }, data: { status: 'SENT', sentAt: new Date() } });

    const scheduled = await agent.get('/api/emails?status=scheduled').expect(200);
    assert.equal(scheduled.body.total, 1);
    assert.equal(scheduled.body.items[0].subject, 'Quick question');
    const sentOrFailed = await agent.get('/api/emails?status=SENT,FAILED').expect(200);
    assert.equal(sentOrFailed.body.total, 1);
    await agent.get('/api/emails?status=bogus').expect(400);

    const detail = await agent.get(`/api/emails/${batch.emails[1].id}`).expect(200);
    assert.deepEqual(detail.body.email.events.map((e: { type: string }) => e.type), ['scheduled']);
    await (await signedInAgent(app, bob.user.email)).get(`/api/emails/${batch.emails[1].id}`).expect(404);
  });

  it('lists only the signed-in user\'s senders and never returns credentials', async () => {
    const res = await (await signedInAgent(app, alice.user.email)).get('/api/senders').expect(200);
    assert.deepEqual(res.body.items.map((s: { id: string }) => s.id), [alice.sender.id]);
    const json = JSON.stringify(res.body);
    assert.ok(!json.includes('smtpPass') && !json.includes('smtpUser') && !json.includes('password'));
  });
});

describe('cancel and retry', () => {
  async function scheduleOne(agent: Awaited<ReturnType<typeof signedInAgent>>) {
    const { batch } = (await agent.post('/api/batches').send({ ...validBody(), recipients: ['lead@example.com'] }).expect(201)).body;
    return batch.emails[0].id as string;
  }

  it('cancels a scheduled email, removes its job, and refuses to cancel it twice', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    const emailId = await scheduleOne(agent);
    const res = await agent.post(`/api/emails/${emailId}/cancel`).expect(200);
    assert.equal(res.body.email.status, 'CANCELLED');
    assert.deepEqual(res.body.email.events.map((e: { type: string }) => e.type), ['scheduled', 'cancelled']);
    assert.deepEqual(enqueuer.discarded, [emailId]);
    const again = await agent.post(`/api/emails/${emailId}/cancel`).expect(409);
    assert.equal(again.body.error.code, 'EMAIL_NOT_CANCELLABLE');
  });

  it('does not cancel emails that are sending or sent, or that belong to someone else', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    const emailId = await scheduleOne(agent);
    await (await signedInAgent(app, bob.user.email)).post(`/api/emails/${emailId}/cancel`).expect(404);
    for (const status of ['PROCESSING', 'SENT'] as const) {
      await prisma.email.update({ where: { id: emailId }, data: { status } });
      await agent.post(`/api/emails/${emailId}/cancel`).expect(409);
    }
  });

  it('cancels successfully even if the job cannot be removed (worker skips it)', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    const emailId = await scheduleOne(agent);
    enqueuer.failWith = new Error('Connection is closed');
    await agent.post(`/api/emails/${emailId}/cancel`).expect(200);
    assert.equal((await prisma.email.findUniqueOrThrow({ where: { id: emailId } })).status, 'CANCELLED');
  });

  it('retries a FAILED or UNKNOWN email with a fresh attempt budget and replaces the finished job', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    for (const status of ['FAILED', 'UNKNOWN'] as const) {
      const emailId = await scheduleOne(agent);
      await prisma.email.update({ where: { id: emailId }, data: { status, attempts: 5, lastError: '550 Mailbox unavailable' } });
      const res = await agent.post(`/api/emails/${emailId}/retry`).expect(200);
      assert.equal(res.body.email.status, 'SCHEDULED');
      assert.equal(res.body.email.attempts, 0);
      assert.equal(res.body.email.lastError, null);
      const retryEvent = res.body.email.events.at(-1);
      assert.equal(retryEvent.type, 'manual_retry');
      assert.deepEqual(retryEvent.detail, { previousAttempts: 5, previousError: '550 Mailbox unavailable' });
      assert.equal(enqueuer.jobs.at(-1)?.emailId, emailId);
      assert.deepEqual(enqueuer.options.at(-1), { replaceFinished: true });
    }
    assert.equal(await prisma.outboxMessage.count({ where: { publishedAt: null } }), 0);
  });

  it('refuses to retry emails that are not failed or unknown', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    const emailId = await scheduleOne(agent);
    const res = await agent.post(`/api/emails/${emailId}/retry`).expect(409);
    assert.equal(res.body.error.code, 'EMAIL_NOT_RETRYABLE');
    await prisma.email.update({ where: { id: emailId }, data: { status: 'SENT' } });
    await agent.post(`/api/emails/${emailId}/retry`).expect(409);
  });
});

describe('batch spacing and hourly limit', () => {
  it('stores the effective delay (never below the sender-wide minimum) and spaces emails by it', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    const recipients = ['a@example.com', 'b@example.com', 'c@example.com'];
    const slow = (await agent.post('/api/batches').send({ ...validBody(), recipients, delayBetweenMs: 5000, hourlyLimit: 20 }).expect(201)).body.batch;
    assert.equal(slow.delayBetweenMs, 5000);
    assert.equal(slow.hourlyLimit, 20);
    const start = Date.parse(slow.scheduledAt);
    assert.deepEqual(slow.emails.map((e: { toEmail: string; scheduledAt: string }) => [e.toEmail, Date.parse(e.scheduledAt) - start]), [
      ['a@example.com', 0], ['b@example.com', 5000], ['c@example.com', 10000],
    ]);
    const stored = await prisma.emailBatch.findUniqueOrThrow({ where: { id: slow.id } });
    assert.deepEqual([stored.delayBetweenMs, stored.hourlyLimit], [5000, 20]);

    const belowMinimum = (await agent.post('/api/batches').send({ ...validBody(), recipients, delayBetweenMs: 10 }).expect(201)).body.batch;
    assert.equal(belowMinimum.delayBetweenMs, 100, 'raised to the sender-wide minimum');
    const zero = (await agent.post('/api/batches').send({ ...validBody(), recipients, delayBetweenMs: 0 }).expect(201)).body.batch;
    assert.equal(zero.delayBetweenMs, 100);
  });

  it('rejects invalid delay and limit values, persisting nothing', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    for (const [field, value] of [['delayBetweenMs', -1], ['delayBetweenMs', 1.5], ['delayBetweenMs', '2000'], ['delayBetweenMs', 3_600_001],
      ['hourlyLimit', 0], ['hourlyLimit', -5], ['hourlyLimit', 2.5], ['hourlyLimit', 'ten']] as const) {
      const res = await agent.post('/api/batches').send({ ...validBody(), [field]: value }).expect(400);
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
      assert.deepEqual(res.body.error.details.map((d: { path: string }) => d.path), [field], `${field}=${String(value)}`);
    }
    assert.equal(await prisma.emailBatch.count(), 0);
    assert.equal(await prisma.outboxMessage.count(), 0);
  });

  it("enforces the sender's limit: the configured maximum, lowered by the sender's own hourly_limit", async () => {
    const agent = await signedInAgent(app, alice.user.email);
    await agent.post('/api/batches').send({ ...validBody(), hourlyLimit: 10000 }).expect(201);
    const over = await agent.post('/api/batches').send({ ...validBody(), hourlyLimit: 10001 }).expect(400);
    assert.deepEqual(over.body.error.details, [{ path: 'hourlyLimit', message: "Must not exceed this sender's limit of 10000 per window" }]);

    await prisma.senderAccount.update({ where: { id: alice.sender.id }, data: { hourlyLimit: 25 } });
    const defaulted = (await agent.post('/api/batches').send(validBody()).expect(201)).body.batch;
    assert.equal(defaulted.hourlyLimit, 25, "defaults to the sender's own lower limit");
    await agent.post('/api/batches').send({ ...validBody(), hourlyLimit: 26 }).expect(400);
    assert.equal(await prisma.emailBatch.count(), 2, 'rejected requests created nothing');
  });

  it('treats the new fields as part of the idempotent request', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    const body = { ...validBody(), delayBetweenMs: 3000, hourlyLimit: 40 };
    const first = await agent.post('/api/batches').set('Idempotency-Key', 'spaced-1').send(body).expect(201);
    const replay = await agent.post('/api/batches').set('Idempotency-Key', 'spaced-1').send(body).expect(200);
    assert.equal(replay.body.batch.id, first.body.batch.id);
    for (const changed of [{ delayBetweenMs: 4000 }, { hourlyLimit: 41 }]) {
      const res = await agent.post('/api/batches').set('Idempotency-Key', 'spaced-1').send({ ...body, ...changed }).expect(409);
      assert.equal(res.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
    }
    // Omitting the fields on a replay of a request that used the defaults still matches.
    const plain = validBody();
    const a = await agent.post('/api/batches').set('Idempotency-Key', 'plain-1').send(plain).expect(201);
    const b = await agent.post('/api/batches').set('Idempotency-Key', 'plain-1').send(plain).expect(200);
    assert.equal(a.body.batch.id, b.body.batch.id);
    assert.equal(await prisma.emailBatch.count(), 2);
  });
});
