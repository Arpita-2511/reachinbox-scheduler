import type { Prisma } from '../generated/prisma/client.js';
import type { SecretBox } from '../lib/crypto.js';
import type { PrismaClient } from '../lib/database.js';
import type { Logger } from '../lib/logger.js';
import { emailDomain } from '../domain/email-address.js';
import { expireStaleClaims } from '../domain/email-lifecycle.js';
import { classifySendFailure, type Mailer, type SendResult } from '../mail/mailer.js';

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
  now?: () => number;
  random?: () => number;
}

/**
 * A job may fire this much before its due time (timer granularity, small clock differences between
 * hosts) and still be processed. Kept well below the smallest allowed retry backoff (SEND_BACKOFF_MS).
 */
const DUE_TOLERANCE_MS = 250;
const MAX_RETRY_DELAY_MS = 15 * 60_000;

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
  now = Date.now,
  random = Math.random,
}: EmailSendProcessorDeps) {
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

  return async function processEmail(emailId: string): Promise<ProcessOutcome> {
    const nowMs = now();
    const dueBy = new Date(nowMs + DUE_TOLERANCE_MS);

    // Atomic claim: only one run can move a due email out of SCHEDULED. Anything else (already
    // sent, cancelled, claimed elsewhere, or not due yet) is handled by inspectUnclaimed.
    const claimed = await prisma.email.updateMany({
      where: {
        id: emailId,
        status: 'SCHEDULED',
        scheduledAt: { lte: dueBy },
        OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: dueBy } }],
      },
      data: { status: 'PROCESSING', attempts: { increment: 1 }, leaseUntil: new Date(nowMs + processingLeaseMs) },
    });
    if (claimed.count === 0) return inspectUnclaimed(emailId, nowMs);

    const email = await prisma.email.findUniqueOrThrow({
      where: { id: emailId },
      include: { batch: { select: { subject: true, body: true } }, sender: true },
    });
    const attempt = email.attempts;
    await prisma.emailEvent.create({ data: { emailId, type: 'processing', fromStatus: 'SCHEDULED', toStatus: 'PROCESSING', detail: { attempt } } });

    let result: SendResult;
    try {
      const { sender } = email;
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
          to: email.toEmail,
          subject: email.batch.subject,
          text: email.batch.body,
          messageId: `<${email.id}@${emailDomain(sender.fromEmail)}>`,
        },
      );
    } catch (err) {
      return recordFailure(emailId, attempt, err);
    }

    await recordSuccess(emailId, attempt, result);
    logger.info({ emailId, messageId: result.messageId, attempt }, 'Email sent');
    return { kind: 'sent' };
  };
}
