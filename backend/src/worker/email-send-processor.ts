import type { Prisma } from '../generated/prisma/client.js';
import type { SecretBox } from '../lib/crypto.js';
import type { PrismaClient } from '../lib/database.js';
import type { Logger } from '../lib/logger.js';
import { emailDomain } from '../domain/email-address.js';
import { expireStaleClaims } from '../domain/email-lifecycle.js';
import { classifySendFailure, type Mailer, type SendResult } from '../mail/mailer.js';
import type { RateLimitConfig } from '../config/env.js';
import { batchRateSettings, senderWindowLimit } from '../domain/rate-limit-policy.js';
import type { Reservation, SendSlotLimiter } from '../rate-limit/send-slot-limiter.js';

/**
 * What happened to one job run. The BullMQ handler turns `retry`/`wait` into a re-delay of the same
 * job, and `failed`/`unknown` into a failed job.
 */
export type ProcessOutcome =
  | { kind: 'sent' }
  | { kind: 'failed'; reason: string }
  | { kind: 'unknown'; reason: string }
  | { kind: 'retry'; at: Date; reason: string }
  | { kind: 'wait'; at: Date }
  | { kind: 'skipped' };

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
}

export interface EmailSendProcessorDeps {
  prisma: PrismaClient;
  mailer: Mailer;
  secretBox: SecretBox;
  logger: Logger;
  processingLeaseMs: number;
  retry: RetryPolicy;
  limiter: SendSlotLimiter;
  rateLimits: RateLimitConfig;
  /**
   * Called when a reservation fills a sender's limit for its window. Must be idempotent; if it
   * throws, the email is not sent yet and the job retries shortly (the flag is kept on the reservation).
   */
  onSenderLimitReached?: (event: SenderLimitReached) => Promise<void>;
  /** Fixed clock for tests. When set it is also used by the limiter; otherwise the limiter uses Redis time. */
  now?: () => number;
  random?: () => number;
}

export interface SenderLimitReached {
  senderId: string;
  windowStartMs: number;
  limit: number;
  /** When the next email of this sender can go out (start of the next window). */
  nextWindowStartMs: number;
}

/** How long to wait before trying again when the limiter or the limit hook is unavailable. */
const LIMITER_RETRY_MS = 5000;

/**
 * A job may fire this much before its due time (timer granularity, small clock differences between
 * hosts) and still be processed. Kept well below the smallest allowed retry backoff (SEND_BACKOFF_MS).
 */
const DUE_TOLERANCE_MS = 250;
const MAX_RETRY_DELAY_MS = 15 * 60_000;

const EMAIL_FOR_SENDING = {
  id: true,
  status: true,
  scheduledAt: true,
  nextAttemptAt: true,
  attempts: true,
  senderId: true,
  batchId: true,
  sender: { select: { hourlyLimit: true } },
  batch: { select: { delayBetweenMs: true, hourlyLimit: true } },
} as const;
type EmailForSending = Prisma.EmailGetPayload<{ select: typeof EMAIL_FOR_SENDING }>;

/** Exponential backoff with ±20% jitter: base, 2x base, 4x base, ... capped at 15 minutes. */
export function retryDelayMs(attempt: number, baseDelayMs: number, random: () => number = Math.random): number {
  const exponential = baseDelayMs * 2 ** Math.max(0, attempt - 1);
  return Math.round(Math.min(MAX_RETRY_DELAY_MS, exponential * (0.8 + 0.4 * random())));
}

/** Short, credential-free description of an SMTP/transport error for storage and display. */
export function describeSendError(err: unknown): string {
  if (!(err instanceof Error)) return 'Unknown error';
  const code = (err as { responseCode?: unknown }).responseCode;
  const text = err.message.replace(/\s+/g, ' ').trim();
  return (typeof code === 'number' && !text.includes(String(code)) ? `${code} ${text}` : text).slice(0, 500);
}

export function createEmailSendProcessor({
  prisma,
  mailer,
  secretBox,
  logger,
  processingLeaseMs,
  retry,
  limiter,
  rateLimits,
  onSenderLimitReached,
  now: injectedNow,
  random = Math.random,
}: EmailSendProcessorDeps) {
  const now = injectedNow ?? Date.now;

  async function releaseReservation(email: { id: string; senderId: string; batchId: string }, mode: 'retry' | 'consume', slotMs?: number) {
    try {
      await limiter.release({ emailId: email.id, senderId: email.senderId, batchId: email.batchId }, { mode, ...(slotMs === undefined ? {} : { expectedSlotMs: slotMs }) });
    } catch (err) {
      // The binding expires on its own; counters are unaffected either way.
      logger.warn({ err, emailId: email.id, mode }, 'Could not release rate-limit reservation');
    }
  }
  /** Applies a status change and its audit event only if `where` still matches (no lost updates). */
  async function transition(
    emailId: string,
    where: Prisma.EmailWhereInput,
    data: Prisma.EmailUpdateManyMutationInput,
    event: Omit<Prisma.EmailEventUncheckedCreateInput, 'emailId'>,
  ): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      const result = await tx.email.updateMany({ where: { id: emailId, ...where }, data });
      if (result.count === 0) return false;
      await tx.emailEvent.create({ data: { emailId, ...event } });
      return true;
    });
  }

  /** Explains why an email could not be claimed, and what the job should do next. */
  async function inspectUnclaimed(emailId: string, nowMs: number): Promise<ProcessOutcome> {
    const email = await prisma.email.findUnique({
      where: { id: emailId },
      select: { status: true, scheduledAt: true, nextAttemptAt: true, leaseUntil: true },
    });
    if (!email) return { kind: 'skipped' };

    if (email.status === 'SCHEDULED') {
      // Fired early (e.g. a retry whose re-delay was lost in a crash): wait until it is due.
      const due = Math.max(email.scheduledAt.getTime(), email.nextAttemptAt?.getTime() ?? 0);
      return { kind: 'wait', at: new Date(due) };
    }
    if (email.status === 'PROCESSING') {
      if (email.leaseUntil && email.leaseUntil.getTime() > nowMs) {
        // Another run holds the claim. Look again when it expires, in case that worker died.
        return { kind: 'wait', at: new Date(email.leaseUntil.getTime() + DUE_TOLERANCE_MS) };
      }
      const marked = await expireStaleClaims(prisma, nowMs, [emailId]);
      for (const claim of marked) await releaseReservation(claim, 'consume');
      if (marked.length > 0) {
        logger.warn({ emailId }, 'Previous delivery attempt was interrupted; outcome unknown');
        return { kind: 'unknown', reason: 'claim expired' };
      }
    }
    return { kind: 'skipped' }; // SENT, FAILED, UNKNOWN or CANCELLED: never touched again automatically
  }

  async function recordSuccess(emailId: string, attempt: number, result: SendResult): Promise<void> {
    const data = { status: 'SENT' as const, sentAt: new Date(now()), messageId: result.messageId, previewUrl: result.previewUrl, lastError: null, leaseUntil: null };
    const detail = { messageId: result.messageId, attempt };
    if (await transition(emailId, { status: 'PROCESSING', attempts: attempt }, data, { type: 'sent', fromStatus: 'PROCESSING', toStatus: 'SENT', detail })) return;
    // The claim expired and was marked UNKNOWN while SMTP was still working; the result is now known.
    if (await transition(emailId, { status: 'UNKNOWN', attempts: attempt }, data, { type: 'sent_late', fromStatus: 'UNKNOWN', toStatus: 'SENT', detail })) {
      logger.warn({ emailId }, 'Delivery confirmed after the claim had expired');
      return;
    }
    logger.error({ emailId }, 'Email was sent but its record changed meanwhile; result not stored');
  }

  async function recordFailure(emailId: string, attempt: number, err: unknown): Promise<ProcessOutcome> {
    const reason = describeSendError(err);
    const kind = classifySendFailure(err);
    const claim = { status: 'PROCESSING' as const, attempts: attempt };

    if (kind === 'ambiguous') {
      const message = `Delivery outcome unknown (${reason}). Not retried automatically, to avoid a duplicate.`;
      await transition(emailId, claim, { status: 'UNKNOWN', lastError: message, leaseUntil: null }, {
        type: 'unknown', fromStatus: 'PROCESSING', toStatus: 'UNKNOWN', detail: { reason, attempt },
      });
      logger.warn({ emailId, reason }, 'Delivery outcome unknown');
      return { kind: 'unknown', reason: message };
    }

    if (kind === 'transient' && attempt < retry.maxAttempts) {
      const at = new Date(now() + retryDelayMs(attempt, retry.baseDelayMs, random));
      await transition(emailId, claim, { status: 'SCHEDULED', nextAttemptAt: at, lastError: reason, leaseUntil: null }, {
        type: 'retry_scheduled', fromStatus: 'PROCESSING', toStatus: 'SCHEDULED', detail: { reason, attempt, retryAt: at.toISOString() },
      });
      logger.warn({ emailId, reason, attempt, retryAt: at }, 'Temporary send failure; retry scheduled');
      return { kind: 'retry', at, reason };
    }

    const final = kind === 'transient' ? `Gave up after ${attempt} attempts: ${reason}`.slice(0, 500) : reason;
    await transition(emailId, claim, { status: 'FAILED', lastError: final, leaseUntil: null }, {
      type: 'failed', fromStatus: 'PROCESSING', toStatus: 'FAILED', detail: { reason, attempt, kind },
    });
    logger.warn({ emailId, reason: final }, 'Email send failed');
    return { kind: 'failed', reason: final };
  }

  /** Reserves (or re-reads) this email's send slot. Returns the outcome to use if it cannot send now. */
  async function reserveSlot(email: EmailForSending, dueMs: number, nowMs: number): Promise<{ reservation: Reservation } | { outcome: ProcessOutcome }> {
    const senderLimit = senderWindowLimit(email.sender.hourlyLimit, rateLimits);
    const batch = batchRateSettings(email.batch, senderLimit, rateLimits);
    let reservation: Reservation;
    try {
      reservation = await limiter.reserve({
        emailId: email.id,
        senderId: email.senderId,
        batchId: email.batchId,
        earliestMs: dueMs,
        senderLimit,
        batchLimit: batch.limit,
        senderGapMs: rateLimits.minDelayBetweenEmailsMs,
        batchGapMs: batch.gapMs,
        // Only a first reservation queues behind the rest of its batch; retries are not sent to the back.
        ordered: email.nextAttemptAt === null,
        ...(injectedNow ? { nowMs } : {}),
      });
    } catch (err) {
      // Never send without a reservation; the email stays in PostgreSQL and the job tries again.
      logger.warn({ err, emailId: email.id }, 'Rate limiter unavailable; send postponed');
      return { outcome: { kind: 'wait', at: new Date(nowMs + LIMITER_RETRY_MS) } };
    }

    if (reservation.senderLimitReached && onSenderLimitReached) {
      try {
        await onSenderLimitReached({
          senderId: email.senderId,
          windowStartMs: reservation.windowStartMs,
          limit: senderLimit,
          nextWindowStartMs: reservation.windowStartMs + rateLimits.windowMs,
        });
      } catch (err) {
        logger.warn({ err, emailId: email.id }, 'Could not record rate-limit event; retrying shortly');
        return { outcome: { kind: 'wait', at: new Date(nowMs + LIMITER_RETRY_MS) } };
      }
    }
    return { reservation };
  }

  /** Persists a deferral (DEFERRED + next_attempt_at) unless it is already recorded. */
  async function recordDeferral(email: EmailForSending, reservation: Reservation): Promise<void> {
    const at = new Date(reservation.slotMs);
    if (email.status === 'DEFERRED' && email.nextAttemptAt?.getTime() === at.getTime()) return;
    const deferred = await transition(
      email.id,
      { status: email.status, attempts: email.attempts },
      { status: 'DEFERRED', nextAttemptAt: at },
      {
        type: 'deferred', fromStatus: email.status, toStatus: 'DEFERRED',
        detail: { slot: at.toISOString(), window: new Date(reservation.windowStartMs).toISOString(), reason: reservation.reason },
      },
    );
    if (deferred) logger.info({ emailId: email.id, slot: at, reason: reservation.reason }, 'Email deferred by rate limit');
  }

  return async function processEmail(emailId: string): Promise<ProcessOutcome> {
    const nowMs = now();
    const email = await prisma.email.findUnique({ where: { id: emailId }, select: EMAIL_FOR_SENDING });
    if (!email) return { kind: 'skipped' };
    if (email.status !== 'SCHEDULED' && email.status !== 'DEFERRED') return inspectUnclaimed(emailId, nowMs);

    const dueMs = Math.max(email.scheduledAt.getTime(), email.nextAttemptAt?.getTime() ?? 0);
    if (dueMs > nowMs + DUE_TOLERANCE_MS) return { kind: 'wait', at: new Date(dueMs) };

    const reserved = await reserveSlot(email, dueMs, nowMs);
    if ('outcome' in reserved) return reserved.outcome;
    const { reservation } = reserved;

    // Compared on the limiter's own clock: a slow run must not mistake "now" for a future slot.
    if (reservation.slotMs > reservation.nowMs + DUE_TOLERANCE_MS) {
      // Over a limit or too close to another send: the same job waits for the reserved slot.
      // A deferral is not a send attempt: `attempts` is unchanged.
      await recordDeferral(email, reservation);
      return { kind: 'wait', at: new Date(reservation.slotMs) };
    }

    // Atomic claim, guarded on the status and attempt number just read: only one run can win.
    const claimed = await prisma.email.updateMany({
      where: { id: emailId, status: email.status, attempts: email.attempts },
      data: { status: 'PROCESSING', attempts: { increment: 1 }, leaseUntil: new Date(nowMs + processingLeaseMs) },
    });
    if (claimed.count === 0) return inspectUnclaimed(emailId, nowMs);

    const full = await prisma.email.findUniqueOrThrow({
      where: { id: emailId },
      include: { batch: { select: { subject: true, body: true } }, sender: true },
    });
    const attempt = full.attempts;
    await prisma.emailEvent.create({
      data: { emailId, type: 'processing', fromStatus: email.status, toStatus: 'PROCESSING', detail: { attempt, slot: new Date(reservation.slotMs).toISOString() } },
    });

    let result: SendResult;
    try {
      const { sender } = full;
      result = await mailer.send(
        {
          senderId: sender.id,
          version: sender.updatedAt.getTime(),
          host: sender.smtpHost,
          port: sender.smtpPort,
          secure: sender.smtpSecure,
          user: sender.smtpUser,
          pass: secretBox.decrypt(sender.smtpPassEnc),
        },
        {
          from: { name: sender.displayName, address: sender.fromEmail },
          to: full.toEmail,
          subject: full.batch.subject,
          text: full.batch.body,
          messageId: `<${full.id}@${emailDomain(sender.fromEmail)}>`,
        },
      );
    } catch (err) {
      const outcome = await recordFailure(emailId, attempt, err);
      // D2: a retry needs a new slot (the failed attempt still counts). Otherwise the slot is used up.
      await releaseReservation(email, outcome.kind === 'retry' ? 'retry' : 'consume', reservation.slotMs);
      return outcome;
    }

    await recordSuccess(emailId, attempt, result);
    await releaseReservation(email, 'consume', reservation.slotMs);
    logger.info({ emailId, messageId: result.messageId, attempt }, 'Email sent');
    return { kind: 'sent' };
  };
}
