// Worker job logic against the real test database, with a fake mailer (no SMTP traffic).
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, beforeEach, describe, it } from 'node:test';
import { createSecretBox } from '../../src/lib/crypto.js';
import { createLogger } from '../../src/lib/logger.js';
import { MailSendError } from '../../src/mail/mailer.js';
import { Redis } from 'ioredis';
import type { RateLimitConfig } from '../../src/config/env.js';
import { createSendSlotLimiter, type SendSlotLimiter } from '../../src/rate-limit/send-slot-limiter.js';
import { createEmailSendProcessor, retryDelayMs, type EmailSendProcessorDeps, type SenderLimitReached } from '../../src/worker/email-send-processor.js';
import { FakeMailer } from '../helpers/fakes.js';
import { createTestDatabase, createUserWithSender, resetDatabase, testRedisUrl, testSecretBox } from '../helpers/integration.js';

const db = createTestDatabase();
const { prisma } = db;
const logger = createLogger({ logLevel: 'silent' });
const LEASE_MS = 60_000;
let mailer: FakeMailer;
let clock: number;
let processEmail: ReturnType<typeof createEmailSendProcessor>;
const redis = new Redis(testRedisUrl(), { maxRetriesPerRequest: 1 });
let limiterPrefix: string;

/** Send-behaviour tests run with no gap and generous limits, so rate limiting never interferes. */
const NO_LIMITS: RateLimitConfig = { minDelayBetweenEmailsMs: 0, maxPerSenderPerWindow: 10_000, maxGlobalPerWindow: 0, windowMs: 3_600_000 };

function limiterFor(rateLimits: RateLimitConfig): SendSlotLimiter {
  return createSendSlotLimiter(redis, { windowMs: rateLimits.windowMs, maxGlobalPerWindow: rateLimits.maxGlobalPerWindow, keyPrefix: limiterPrefix });
}

function makeProcessor(rateLimits: RateLimitConfig = NO_LIMITS, extra: Partial<EmailSendProcessorDeps> = {}) {
  return createEmailSendProcessor({
    prisma, mailer, secretBox: testSecretBox, logger, processingLeaseMs: LEASE_MS,
    retry: { maxAttempts: 3, baseDelayMs: 1000 }, now: () => clock, random: () => 0.5,
    limiter: limiterFor(rateLimits), rateLimits, ...extra,
  });
}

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
  limiterPrefix = `test:rl:processor:${randomUUID()}:`;
  processEmail = makeProcessor();
});
after(async () => {
  const keys = await redis.keys('test:rl:processor:*'); // only this file's keys
  if (keys.length) await redis.del(...keys);
  redis.disconnect();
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

describe('rate limits in the send lifecycle', () => {
  const WINDOW = 60_000;
  const limits = (overrides: Partial<RateLimitConfig> = {}): RateLimitConfig => ({ ...NO_LIMITS, windowMs: WINDOW, ...overrides });

  /** Two emails of the same sender and batch, both due now. */
  async function twoEmailsDueNow() {
    const first = await scheduledEmail();
    const second = await prisma.email.create({
      data: { batchId: first.email.batchId, userId: first.email.userId, senderId: first.sender.id, toEmail: 'lead2@example.com', scheduledAt: new Date(clock) },
    });
    return { first: first.email, second, sender: first.sender };
  }

  it('defers an email over the sender limit to the next window without counting an attempt, then sends it', async () => {
    clock = Math.floor(clock / WINDOW) * WINDOW + 1000;
    const hits: SenderLimitReached[] = [];
    const run = makeProcessor(limits({ maxPerSenderPerWindow: 1 }), { onSenderLimitReached: async (e) => void hits.push(e) });
    const { first, second } = await twoEmailsDueNow();

    assert.deepEqual(await run(first.id), { kind: 'sent' });
    const nextWindow = Math.floor(clock / WINDOW) * WINDOW + WINDOW;
    assert.deepEqual(await run(second.id), { kind: 'wait', at: new Date(nextWindow) });

    let stored = await load(second.id);
    assert.equal(stored.status, 'DEFERRED');
    assert.equal(stored.nextAttemptAt?.getTime(), nextWindow);
    assert.equal(stored.attempts, 0, 'a deferral is not a send attempt');
    assert.deepEqual(stored.events.map((e) => [e.type, e.toStatus, (e.detail as { reason?: string } | null)?.reason]), [['deferred', 'DEFERRED', 'sender_limit']]);
    assert.equal(mailer.sent.length, 1);
    // The first email filled the current window; the deferred one is the first (and, at limit 1, filling) booking of the next.
    const thisWindow = Math.floor(clock / WINDOW) * WINDOW;
    assert.deepEqual(hits, [
      { senderId: first.senderId, windowStartMs: thisWindow, limit: 1, nextWindowStartMs: nextWindow },
      { senderId: first.senderId, windowStartMs: nextWindow, limit: 1, nextWindowStartMs: nextWindow + WINDOW },
    ]);

    // Fired again before its slot: waits, no new event, no new reservation.
    assert.deepEqual(await run(second.id), { kind: 'wait', at: new Date(nextWindow) });
    assert.equal((await load(second.id)).events.length, 1);

    clock = nextWindow;
    assert.deepEqual(await run(second.id), { kind: 'sent' });
    stored = await load(second.id);
    assert.equal(stored.status, 'SENT');
    assert.equal(stored.attempts, 1);
    assert.deepEqual(stored.events.map((e) => [e.type, e.fromStatus]), [['deferred', 'SCHEDULED'], ['processing', 'DEFERRED'], ['sent', 'PROCESSING']]);
    // Sending at its reserved slot reuses the reservation, whose "filled" flag repeats the same
    // (sender, window) notice: the hook is idempotent by contract and the event store de-duplicates.
    assert.deepEqual(hits[2], hits[1]);
    assert.equal(new Set(hits.map((h) => `${h.senderId}:${h.windowStartMs}`)).size, 2);
  });

  it('keeps the sender-wide minimum gap across batches: an email of another batch is deferred by the gap', async () => {
    const run = makeProcessor(limits({ minDelayBetweenEmailsMs: 1500 }));
    const { first, sender } = await twoEmailsDueNow();
    const otherBatch = await prisma.emailBatch.create({
      data: { userId: first.userId, senderId: sender.id, subject: 'Other', body: 'Body', startAt: new Date(clock), delayBetweenMs: 0, hourlyLimit: 0, recipientCount: 1 },
    });
    const second = await prisma.email.create({
      data: { batchId: otherBatch.id, userId: first.userId, senderId: sender.id, toEmail: 'other@example.com', scheduledAt: new Date(clock) },
    });
    assert.deepEqual(await run(first.id), { kind: 'sent' });
    assert.deepEqual(await run(second.id), { kind: 'wait', at: new Date(clock + 1500) });
    const stored = await load(second.id);
    assert.equal(stored.status, 'DEFERRED');
    assert.equal((stored.events[0]?.detail as { reason?: string }).reason, 'sender_gap');
  });

  it('a temporary failure releases the slot; the retry reserves and counts again (D2, D4)', async () => {
    clock = Math.floor(clock / WINDOW) * WINDOW + 1000;
    const run = makeProcessor(limits({ maxPerSenderPerWindow: 2 }));
    const { first, second } = await twoEmailsDueNow();
    mailer.failWith = smtpError(421, 'Try again later');
    assert.equal((await run(first.id)).kind, 'retry');
    mailer.failWith = null;
    clock += 1000; // retry time (1000 ms backoff, no jitter)
    assert.deepEqual(await run(first.id), { kind: 'sent' }, 'the retry got a new slot in the same window');
    // Two reserved attempts used the window's 2 places: the other email has to wait.
    const nextWindow = Math.floor(clock / WINDOW) * WINDOW + WINDOW;
    assert.deepEqual(await run(second.id), { kind: 'wait', at: new Date(nextWindow) });
    assert.equal((await load(first.id)).attempts, 2);
  });

  it('never resends an UNKNOWN email, even after its slot', async () => {
    const run = makeProcessor(limits());
    const { email } = await scheduledEmail();
    mailer.failWith = smtpError(undefined, 'Connection closed unexpectedly', true, 'ECONNECTION');
    assert.equal((await run(email.id)).kind, 'unknown');
    mailer.failWith = null;
    clock += WINDOW;
    assert.deepEqual(await run(email.id), { kind: 'skipped' });
    assert.equal(mailer.sent.length, 0);
  });

  it('does not send a deferred email that was cancelled meanwhile', async () => {
    clock = Math.floor(clock / WINDOW) * WINDOW + 1000;
    const run = makeProcessor(limits({ maxPerSenderPerWindow: 1 }));
    const { first, second } = await twoEmailsDueNow();
    await run(first.id);
    await run(second.id);
    await prisma.email.update({ where: { id: second.id }, data: { status: 'CANCELLED' } });
    clock += 2 * WINDOW;
    assert.deepEqual(await run(second.id), { kind: 'skipped' });
    assert.equal(mailer.sent.length, 1);
  });

  it('does not send when the limiter is unavailable, and leaves the email untouched', async () => {
    const broken: SendSlotLimiter = {
      reserve: async () => { throw new Error('connect ECONNREFUSED'); },
      release: async () => false,
    };
    const run = makeProcessor(limits(), { limiter: broken });
    const { email } = await scheduledEmail();
    assert.deepEqual(await run(email.id), { kind: 'wait', at: new Date(clock + 5000) });
    const stored = await load(email.id);
    assert.deepEqual([stored.status, stored.attempts, stored.events.length], ['SCHEDULED', 0, 0]);
    assert.equal(mailer.sent.length, 0);
  });

  it('does not send yet when the sender-limit event cannot be recorded, and retries it', async () => {
    let failures = 1;
    const run = makeProcessor(limits({ maxPerSenderPerWindow: 1 }), {
      onSenderLimitReached: async () => { if (failures-- > 0) throw new Error('database unavailable'); },
    });
    const { email } = await scheduledEmail();
    assert.deepEqual(await run(email.id), { kind: 'wait', at: new Date(clock + 5000) });
    assert.equal(mailer.sent.length, 0);
    assert.deepEqual(await run(email.id), { kind: 'sent' }, 'the same reservation is reused; the event is recorded on the retry');
  });

  it('a slow run does not mistake its own slot for a future one (limiter clock is authoritative)', async () => {
    // The limiter's clock has moved on by 1 s since the run started (cold start, slow query):
    // the slot it grants is "now" for the limiter, even though it is later than the run's start time.
    const real = limiterFor(limits());
    const slow: SendSlotLimiter = {
      reserve: (request) => real.reserve({ ...request, nowMs: clock + 1000 }),
      release: (target, options) => real.release(target, options),
    };
    const run = makeProcessor(limits(), { limiter: slow });
    const { email } = await scheduledEmail();
    assert.deepEqual(await run(email.id), { kind: 'sent' });
    const stored = await load(email.id);
    assert.deepEqual(stored.events.map((e) => e.type), ['processing', 'sent'], 'no spurious deferral');
  });

  it('only one of several concurrent runs sends; the others wait', async () => {
    const run = makeProcessor(limits({ minDelayBetweenEmailsMs: 500 }));
    const { email } = await scheduledEmail();
    mailer.delayMs = 50;
    const outcomes = await Promise.all([run(email.id), run(email.id), run(email.id)]);
    assert.deepEqual(outcomes.map((o) => o.kind).sort(), ['sent', 'wait', 'wait']);
    assert.equal(mailer.sent.length, 1);
  });
});
