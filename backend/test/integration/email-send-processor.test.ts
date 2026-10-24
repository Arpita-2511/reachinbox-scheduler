// Worker job logic against the real test database, with a fake mailer (no SMTP traffic).
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, beforeEach, describe, it } from 'node:test';
import { createSecretBox } from '../../src/lib/crypto.js';
import { createLogger } from '../../src/lib/logger.js';
import { MailSendError } from '../../src/mail/mailer.js';
import { createEmailSendProcessor, retryDelayMs } from '../../src/worker/email-send-processor.js';
import { FakeMailer } from '../helpers/fakes.js';
import { createTestDatabase, createUserWithSender, resetDatabase, testSecretBox } from '../helpers/integration.js';

const db = createTestDatabase();
const { prisma } = db;
const logger = createLogger({ logLevel: 'silent' });
const LEASE_MS = 60_000;
let mailer: FakeMailer;
let clock: number;
let processEmail: ReturnType<typeof createEmailSendProcessor>;

const smtpError = (responseCode: number | undefined, message: string, dataTransmitted = false, code?: string) =>
  new MailSendError(Object.assign(new Error(message), { responseCode, code }), dataTransmitted);

async function scheduledEmail(status: 'SCHEDULED' | 'SENT' | 'CANCELLED' = 'SCHEDULED', scheduledAt = new Date(clock)) {
  const { user, sender } = await createUserWithSender(db, `user${randomUUID().slice(0, 8)}`);
  const batch = await prisma.emailBatch.create({
    data: { userId: user.id, senderId: sender.id, subject: 'Hello', body: 'Body text', startAt: scheduledAt, delayBetweenMs: 0, hourlyLimit: 0, recipientCount: 1 },
  });
  const email = await prisma.email.create({
    data: { batchId: batch.id, userId: user.id, senderId: sender.id, toEmail: 'lead@example.com', scheduledAt, status },
  });
  return { email, sender };
}

const load = (id: string) => prisma.email.findUniqueOrThrow({ where: { id }, include: { events: { orderBy: { id: 'asc' } } } });

beforeEach(async () => {
  await resetDatabase(db);
  mailer = new FakeMailer();
  clock = Date.now();
  processEmail = createEmailSendProcessor({
    prisma, mailer, secretBox: testSecretBox, logger, processingLeaseMs: LEASE_MS,
    retry: { maxAttempts: 3, baseDelayMs: 1000 }, now: () => clock, random: () => 0.5,
  });
});
after(async () => {
  await db.close();
});

describe('successful delivery', () => {
  it('sends a due email and records SENT with message id, preview link and timestamps', async () => {
    const { email, sender } = await scheduledEmail();
    assert.deepEqual(await processEmail(email.id), { kind: 'sent' });

    const [sent] = mailer.sent;
    assert.equal(mailer.sent.length, 1);
    assert.equal(sent!.smtp.pass, `${sender.displayName.replace(' sender', '')}-smtp-password`, 'password decrypted for SMTP');
    assert.deepEqual(sent!.message.from, { name: sender.displayName, address: sender.fromEmail });
    assert.equal(sent!.message.messageId, `<${email.id}@ethereal.email>`);

    const stored = await load(email.id);
    assert.equal(stored.status, 'SENT');
    assert.equal(stored.attempts, 1);
    assert.equal(stored.sentAt?.getTime(), clock);
    assert.match(stored.previewUrl ?? '', /^https:\/\/ethereal\.email\/message\//);
    assert.equal(stored.leaseUntil, null);
    assert.deepEqual(stored.events.map((e) => [e.type, e.toStatus]), [['processing', 'PROCESSING'], ['sent', 'SENT']]);
  });
});

describe('failure classification', () => {
  it('retries a temporary failure (4xx) with backoff, then sends', async () => {
    const { email } = await scheduledEmail();
    mailer.failWith = smtpError(421, 'Service not available, try again later');
    const first = await processEmail(email.id);
    assert.equal(first.kind, 'retry');
    assert.equal(first.kind === 'retry' && first.at.getTime(), clock + 1000);

    let stored = await load(email.id);
    assert.equal(stored.status, 'SCHEDULED');
    assert.equal(stored.attempts, 1);
    assert.equal(stored.nextAttemptAt?.getTime(), clock + 1000);
    assert.equal(stored.lastError, '421 Service not available, try again later');

    // Fired before the retry time: the job waits instead of sending.
    assert.deepEqual(await processEmail(email.id), { kind: 'wait', at: new Date(clock + 1000) });

    clock += 1000;
    mailer.failWith = null;
    assert.deepEqual(await processEmail(email.id), { kind: 'sent' });
    stored = await load(email.id);
    assert.equal(stored.status, 'SENT');
    assert.equal(stored.attempts, 2);
    assert.deepEqual(stored.events.map((e) => e.type), ['processing', 'retry_scheduled', 'processing', 'sent']);
  });

  it('gives up after the maximum number of attempts', async () => {
    const { email } = await scheduledEmail();
    mailer.failWith = smtpError(undefined, 'connect ECONNREFUSED 127.0.0.1:2525', false, 'ESOCKET');
    for (let attempt = 1; attempt <= 2; attempt++) {
      const outcome = await processEmail(email.id);
      assert.equal(outcome.kind, 'retry', `attempt ${attempt}`);
      clock += retryDelayMs(attempt, 1000, () => 0.5);
    }
    const last = await processEmail(email.id);
    assert.equal(last.kind, 'failed');
    const stored = await load(email.id);
    assert.equal(stored.status, 'FAILED');
    assert.equal(stored.attempts, 3);
    assert.equal(stored.lastError, 'Gave up after 3 attempts: connect ECONNREFUSED 127.0.0.1:2525');
  });

  it('fails immediately on a permanent error (5xx) without retrying', async () => {
    const { email } = await scheduledEmail();
    mailer.failWith = smtpError(550, 'Mailbox unavailable', true);
    assert.equal((await processEmail(email.id)).kind, 'failed');
    const stored = await load(email.id);
    assert.equal(stored.status, 'FAILED');
    assert.equal(stored.attempts, 1);
    assert.equal(stored.lastError, '550 Mailbox unavailable');
  });

  it('marks UNKNOWN (no retry) when the body was sent but no reply arrived', async () => {
    const { email } = await scheduledEmail();
    mailer.failWith = smtpError(undefined, 'Connection closed unexpectedly', true, 'ECONNECTION');
    assert.equal((await processEmail(email.id)).kind, 'unknown');
    const stored = await load(email.id);
    assert.equal(stored.status, 'UNKNOWN');
    assert.match(stored.lastError ?? '', /^Delivery outcome unknown \(Connection closed unexpectedly\)/);
    assert.deepEqual(await processEmail(email.id), { kind: 'skipped' }, 'never resent automatically');
  });

  it('fails cleanly when the sender password cannot be decrypted', async () => {
    const { email, sender } = await scheduledEmail();
    await prisma.senderAccount.update({ where: { id: sender.id }, data: { smtpPassEnc: createSecretBox(randomBytes(32)).encrypt('x') } });
    assert.equal((await processEmail(email.id)).kind, 'failed');
    const stored = await load(email.id);
    assert.equal(stored.lastError, 'Unable to decrypt secret');
    assert.equal(mailer.sent.length, 0);
  });
});

describe('duplicate and stale runs', () => {
  it('skips emails that were already sent or cancelled, and unknown ids, without sending', async () => {
    const sent = await scheduledEmail('SENT');
    const cancelled = await scheduledEmail('CANCELLED');
    assert.deepEqual(await processEmail(sent.email.id), { kind: 'skipped' });
    assert.deepEqual(await processEmail(cancelled.email.id), { kind: 'skipped' });
    assert.deepEqual(await processEmail(randomUUID()), { kind: 'skipped' });
    assert.equal(mailer.sent.length, 0);
  });

  it('does not send before the scheduled time', async () => {
    const { email } = await scheduledEmail('SCHEDULED', new Date(clock + 60_000));
    assert.deepEqual(await processEmail(email.id), { kind: 'wait', at: new Date(clock + 60_000) });
    assert.equal(mailer.sent.length, 0);
  });

  it('sends only once when the same job is processed concurrently; the loser waits for the claim', async () => {
    const { email } = await scheduledEmail();
    mailer.delayMs = 50;
    const outcomes = await Promise.all([processEmail(email.id), processEmail(email.id), processEmail(email.id)]);
    assert.deepEqual(outcomes.map((o) => o.kind).sort(), ['sent', 'wait', 'wait']);
    assert.equal(mailer.sent.length, 1);
    assert.equal((await load(email.id)).attempts, 1);
  });

  it('marks an email UNKNOWN when its claim expired (worker died mid-send) and never resends it', async () => {
    const { email } = await scheduledEmail();
    await prisma.email.update({ where: { id: email.id }, data: { status: 'PROCESSING', attempts: 1, leaseUntil: new Date(clock - 1) } });
    assert.deepEqual(await processEmail(email.id), { kind: 'unknown', reason: 'claim expired' });
    const stored = await load(email.id);
    assert.equal(stored.status, 'UNKNOWN');
    assert.deepEqual(stored.events.map((e) => e.type), ['unknown']);
    assert.equal(mailer.sent.length, 0);
  });

  it('records SENT if SMTP confirms after the claim had already been marked UNKNOWN', async () => {
    const { email } = await scheduledEmail();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    mailer.send = async (smtp, message) => {
      await gate;
      mailer.sent.push({ smtp, message });
      return { messageId: message.messageId, previewUrl: null };
    };
    const running = processEmail(email.id);
    await new Promise((r) => setTimeout(r, 100));
    clock += LEASE_MS + 1; // the claim expires while SMTP is still in progress
    assert.equal((await processEmail(email.id)).kind, 'unknown');
    release();
    assert.deepEqual(await running, { kind: 'sent' });
    const stored = await load(email.id);
    assert.equal(stored.status, 'SENT');
    assert.deepEqual(stored.events.map((e) => e.type), ['processing', 'unknown', 'sent_late']);
  });
});
