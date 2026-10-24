// Outbox relay against the real test database: recovers jobs that were saved but never queued.
import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { createLogger } from '../../src/lib/logger.js';
import { createOutboxRelay } from '../../src/queue/outbox-relay.js';
import { FakeEnqueuer } from '../helpers/fakes.js';
import { createTestDatabase, createUserWithSender, resetDatabase, waitFor } from '../helpers/integration.js';

const db = createTestDatabase();
const { prisma } = db;
const logger = createLogger({ logLevel: 'silent' });
let enqueuer: FakeEnqueuer;

/** Simulates a batch whose transaction committed but whose jobs never reached Redis. */
async function unpublishedEmails(count: number, status: 'SCHEDULED' | 'SENT' = 'SCHEDULED') {
  const { user, sender } = await createUserWithSender(db, `u${Date.now()}${Math.random().toString(36).slice(2, 6)}`);
  const scheduledAt = new Date(Date.now() + 60_000);
  const batch = await prisma.emailBatch.create({
    data: { userId: user.id, senderId: sender.id, subject: 'S', body: 'B', startAt: scheduledAt, delayBetweenMs: 0, hourlyLimit: 0, recipientCount: count },
  });
  const emails = await prisma.email.createManyAndReturn({
    data: Array.from({ length: count }, (_, i) => ({ batchId: batch.id, userId: user.id, senderId: sender.id, toEmail: `lead${i}@example.com`, scheduledAt, status })),
  });
  await prisma.outboxMessage.createMany({ data: emails.map((e) => ({ kind: 'ENQUEUE_EMAIL' as const, payload: { emailId: e.id } })) });
  return { emails, scheduledAt };
}

beforeEach(async () => {
  await resetDatabase(db);
  enqueuer = new FakeEnqueuer();
});
after(async () => {
  await db.close();
});

describe('outbox relay', () => {
  it('publishes pending rows as jobs at the email\'s scheduled time and marks them published', async () => {
    const { emails, scheduledAt } = await unpublishedEmails(3);
    const relay = createOutboxRelay({ prisma, enqueuer, logger });
    assert.equal(await relay.publishPending(), 3);
    assert.deepEqual(enqueuer.jobs.map((j) => j.emailId).sort(), emails.map((e) => e.id).sort());
    assert.ok(enqueuer.jobs.every((j) => j.sendAt.getTime() === scheduledAt.getTime()));
    assert.equal(await prisma.outboxMessage.count({ where: { publishedAt: null } }), 0);
    assert.equal(await relay.publishPending(), 0, 'nothing left to publish');
  });

  it('marks rows for already-sent emails as published without creating jobs', async () => {
    await unpublishedEmails(2, 'SENT');
    assert.equal(await createOutboxRelay({ prisma, enqueuer, logger }).publishPending(), 2);
    assert.equal(enqueuer.jobs.length, 0);
    assert.equal(await prisma.outboxMessage.count({ where: { publishedAt: null } }), 0);
  });

  it('keeps rows and backs off when Redis is unavailable', async () => {
    await unpublishedEmails(2);
    enqueuer.failWith = new Error('Connection is closed');
    const relay = createOutboxRelay({ prisma, enqueuer, logger, retryDelayMs: 60_000 });
    assert.equal(await relay.publishPending(), 0);

    const rows = await prisma.outboxMessage.findMany();
    assert.ok(rows.every((r) => r.publishedAt === null && r.attempts === 1 && r.lastError === 'Connection is closed'));
    assert.ok(rows.every((r) => r.availableAt.getTime() > Date.now() + 50_000));
    enqueuer.failWith = null;
    assert.equal(await relay.publishPending(), 0, 'rows wait for their retry time');
  });

  it('skips rows with an invalid payload instead of retrying them forever', async () => {
    await prisma.outboxMessage.create({ data: { kind: 'ENQUEUE_EMAIL', payload: { wrong: true } } });
    assert.equal(await createOutboxRelay({ prisma, enqueuer, logger }).publishPending(), 1);
    assert.equal(enqueuer.jobs.length, 0);
  });

  it('never hands the same row to two relays running at once', async () => {
    await unpublishedEmails(5);
    enqueuer.delayMs = 100; // keep the first transaction open while the second runs
    const [a, b] = await Promise.all([
      createOutboxRelay({ prisma, enqueuer, logger }).publishPending(),
      createOutboxRelay({ prisma, enqueuer, logger }).publishPending(),
    ]);
    assert.equal(a + b, 5);
    assert.equal(enqueuer.jobs.length, 5);
    assert.equal(new Set(enqueuer.jobs.map((j) => j.emailId)).size, 5);
  });

  it('runs in the background until stopped', async () => {
    await unpublishedEmails(2);
    const relay = createOutboxRelay({ prisma, enqueuer, logger });
    relay.start(50);
    await waitFor(async () => (await prisma.outboxMessage.count({ where: { publishedAt: null } })) === 0, 5000, 25);
    await relay.stop();
    assert.equal(enqueuer.jobs.length, 2);
  });
});
