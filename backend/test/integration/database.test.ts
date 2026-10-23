// Schema and constraint tests against the real PostgreSQL test database.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Prisma } from '../../src/generated/prisma/client.js';
import { createSecretBox } from '../../src/lib/crypto.js';
import { assertOwned } from '../../src/lib/ownership.js';
import { createTestDatabase, resetDatabase } from '../helpers/integration.js';
import { TEST_ENCRYPTION_KEY } from '../helpers/test-env.js';

const db = createTestDatabase();
const { prisma } = db;
const box = createSecretBox(Buffer.from(TEST_ENCRYPTION_KEY, 'base64'));

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

async function createUserWithSender(label: string) {
  const user = await prisma.user.create({ data: { email: `${label}@test.local`, name: label } });
  const sender = await prisma.senderAccount.create({
    data: {
      userId: user.id,
      displayName: `${label} sender`,
      fromEmail: `${label}.sender@ethereal.email`,
      smtpHost: 'smtp.ethereal.email',
      smtpPort: 587,
      smtpUser: `${label}.sender@ethereal.email`,
      smtpPassEnc: box.encrypt(`${label}-smtp-password`),
    },
  });
  return { user, sender };
}

async function createBatch(userId: string, senderId: string, idempotencyKey?: string) {
  return prisma.emailBatch.create({
    data: {
      userId,
      senderId,
      subject: 'Hello',
      body: 'Body',
      startAt: new Date(Date.now() + 60_000),
      delayBetweenMs: 2000,
      hourlyLimit: 50,
      recipientCount: 1,
      idempotencyKey: idempotencyKey ?? null,
    },
  });
}

before(async () => {
  await resetDatabase(db);
});
beforeEach(async () => {
  await resetDatabase(db);
});
after(async () => {
  await db.close();
});

describe('migrations', () => {
  it('created every application table and no migration is pending', async () => {
    const rows = await prisma.$queryRaw<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`;
    const tables = rows.map((r) => r.table_name);
    for (const t of ['users', 'sender_accounts', 'email_batches', 'emails', 'email_events', 'outbox',
      'slack_connections', 'rate_limit_events', 'sessions', '_prisma_migrations']) {
      assert.ok(tables.includes(t), `missing table ${t}`);
    }
    const [pending] = await prisma.$queryRaw<{ count: bigint }[]>`
      SELECT count(*) AS count FROM _prisma_migrations WHERE finished_at IS NULL`;
    assert.equal(pending?.count, 0n);
  });
});

describe('constraints', () => {
  it('stores encrypted SMTP passwords that only decrypt with the key', async () => {
    const { sender } = await createUserWithSender('alice');
    const stored = await prisma.senderAccount.findUniqueOrThrow({ where: { id: sender.id } });
    assert.ok(!Buffer.from(stored.smtpPassEnc).includes(Buffer.from('alice-smtp-password')));
    assert.equal(box.decrypt(stored.smtpPassEnc), 'alice-smtp-password');
  });

  it('rejects the same recipient twice in one batch (no duplicate emails)', async () => {
    const { user, sender } = await createUserWithSender('alice');
    const batch = await createBatch(user.id, sender.id);
    const email = { batchId: batch.id, userId: user.id, senderId: sender.id, toEmail: 'lead@example.com', scheduledAt: new Date() };
    const created = await prisma.email.create({ data: email });
    assert.equal(created.status, 'SCHEDULED');
    assert.equal(created.attempts, 0);
    await assert.rejects(prisma.email.create({ data: email }), isUniqueViolation);
  });

  it('makes idempotency keys unique per user but not across users', async () => {
    const a = await createUserWithSender('alice');
    const b = await createUserWithSender('bob');
    await createBatch(a.user.id, a.sender.id, 'key-1');
    await assert.rejects(createBatch(a.user.id, a.sender.id, 'key-1'), isUniqueViolation);
    await createBatch(b.user.id, b.sender.id, 'key-1');
    // Batches without a key never conflict.
    await createBatch(a.user.id, a.sender.id);
    await createBatch(a.user.id, a.sender.id);
  });

  it('allows at most one rate-limit event per sender per hour window', async () => {
    const { sender } = await createUserWithSender('alice');
    const windowStart = new Date('2026-10-24T10:00:00.000Z');
    await prisma.rateLimitEvent.create({ data: { senderId: sender.id, windowStart, limitValue: 50 } });
    await assert.rejects(
      prisma.rateLimitEvent.create({ data: { senderId: sender.id, windowStart, limitValue: 50 } }),
      isUniqueViolation,
    );
  });

  it('allows one Slack connection per user', async () => {
    const { user } = await createUserWithSender('alice');
    const data = { userId: user.id, teamId: 'T1', teamName: 'Team', botTokenEnc: box.encrypt('xoxb-1'), scopes: 'chat:write' };
    await prisma.slackConnection.create({ data });
    await assert.rejects(prisma.slackConnection.create({ data }), isUniqueViolation);
  });

  it('prevents deleting a sender that still has batches', async () => {
    const { user, sender } = await createUserWithSender('alice');
    await createBatch(user.id, sender.id);
    await assert.rejects(prisma.senderAccount.delete({ where: { id: sender.id } }));
  });

  it('cascades a user deletion to their senders, batches and emails', async () => {
    const { user, sender } = await createUserWithSender('alice');
    const batch = await createBatch(user.id, sender.id);
    await prisma.email.create({
      data: { batchId: batch.id, userId: user.id, senderId: sender.id, toEmail: 'x@example.com', scheduledAt: new Date() },
    });
    await prisma.user.delete({ where: { id: user.id } });
    assert.equal(await prisma.senderAccount.count(), 0);
    assert.equal(await prisma.emailBatch.count(), 0);
    assert.equal(await prisma.email.count(), 0);
  });
});

describe('user isolation', () => {
  it('lets a user load their own sender but returns 404 for another user\'s', async () => {
    const alice = await createUserWithSender('alice');
    const bob = await createUserWithSender('bob');
    const load = (id: string) => prisma.senderAccount.findUnique({ where: { id } });

    assert.equal(assertOwned(await load(alice.sender.id), alice.user.id).id, alice.sender.id);
    const bobsSender = await load(bob.sender.id);
    assert.throws(() => assertOwned(bobsSender, alice.user.id), { status: 404 });
  });
});
