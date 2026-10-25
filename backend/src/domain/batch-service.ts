import { Prisma, type EmailStatus } from '../generated/prisma/client.js';
import type { PrismaClient } from '../lib/database.js';
import { AppError, notFound } from '../lib/errors.js';
import type { Logger } from '../lib/logger.js';
import { assertOwned } from '../lib/ownership.js';
import type { EmailEnqueuer, EmailToEnqueue } from '../queue/email-queue.js';
import type { RateLimitConfig } from '../config/env.js';
import type { CreateBatchRequest } from './batch-request.js';
import { effectiveBatchDelay, senderWindowLimit } from './rate-limit-policy.js';

const EMAIL_STATUSES = ['SCHEDULED', 'PROCESSING', 'DEFERRED', 'SENT', 'FAILED', 'UNKNOWN', 'CANCELLED'] as const;
export type StatusCounts = Record<EmailStatus, number>;

export interface EmailDto {
  id: string;
  batchId: string;
  toEmail: string;
  subject: string;
  status: EmailStatus;
  scheduledAt: Date;
  nextAttemptAt: Date | null;
  sentAt: Date | null;
  attempts: number;
  messageId: string | null;
  previewUrl: string | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface BatchSummaryDto {
  id: string;
  subject: string;
  scheduledAt: Date;
  recipientCount: number;
  /** Effective gap between consecutive emails of this batch (ms). */
  delayBetweenMs: number;
  /** Effective sends per rate-limit window for this batch. */
  hourlyLimit: number;
  sender: { id: string; displayName: string; fromEmail: string };
  statusCounts: StatusCounts;
  createdAt: Date;
}

export interface BatchDetailDto extends BatchSummaryDto {
  body: string;
  emails: EmailDto[];
}

export interface EmailEventDto {
  type: string;
  fromStatus: EmailStatus | null;
  toStatus: EmailStatus | null;
  detail: unknown;
  createdAt: Date;
}

export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}

export interface Pagination {
  page: number;
  pageSize: number;
}

/** How long the API waits for Redis before leaving publication to the outbox relay. */
const ENQUEUE_TIMEOUT_MS = 5000;

const senderSummary = { select: { id: true, displayName: true, fromEmail: true } } as const;
export const emailWithSubject = { batch: { select: { subject: true } } } as const;

type EmailRow = Prisma.EmailGetPayload<{ include: typeof emailWithSubject }>;

export function toEmailDto(email: EmailRow): EmailDto {
  return {
    id: email.id,
    batchId: email.batchId,
    toEmail: email.toEmail,
    subject: email.batch.subject,
    status: email.status,
    scheduledAt: email.scheduledAt,
    nextAttemptAt: email.nextAttemptAt,
    sentAt: email.sentAt,
    attempts: email.attempts,
    messageId: email.messageId,
    previewUrl: email.previewUrl,
    lastError: email.lastError,
    createdAt: email.createdAt,
    updatedAt: email.updatedAt,
  };
}

function emptyCounts(): StatusCounts {
  return Object.fromEntries(EMAIL_STATUSES.map((s) => [s, 0])) as StatusCounts;
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export interface BatchServiceDeps {
  prisma: PrismaClient;
  enqueuer: EmailEnqueuer;
  logger: Logger;
  rateLimits: Pick<RateLimitConfig, 'minDelayBetweenEmailsMs' | 'maxPerSenderPerWindow'>;
}

export type BatchService = ReturnType<typeof createBatchService>;

export function createBatchService({ prisma, enqueuer, logger, rateLimits }: BatchServiceDeps) {
  async function statusCounts(batchIds: string[]): Promise<Map<string, StatusCounts>> {
    const rows = await prisma.email.groupBy({ by: ['batchId', 'status'], where: { batchId: { in: batchIds } }, _count: { _all: true } });
    const result = new Map(batchIds.map((id) => [id, emptyCounts()]));
    for (const row of rows) result.get(row.batchId)![row.status] = row._count._all;
    return result;
  }

  async function resolveSender(userId: string, senderId: string | undefined) {
    if (senderId) {
      const sender = assertOwned(await prisma.senderAccount.findUnique({ where: { id: senderId } }), userId, 'Sender');
      if (!sender.active) throw new AppError(409, 'SENDER_INACTIVE', 'This sender is inactive');
      return sender;
    }
    const senders = await prisma.senderAccount.findMany({ where: { userId, active: true }, take: 2 });
    if (senders.length === 0) {
      throw new AppError(409, 'NO_SENDER', 'No active sender is configured for this account');
    }
    if (senders.length > 1) {
      throw new AppError(400, 'SENDER_REQUIRED', 'senderId is required when more than one sender is active');
    }
    return senders[0]!;
  }

  /** A repeated request with the same Idempotency-Key must describe the same batch. */
  async function replay(userId: string, key: string, input: CreateBatchRequest) {
    const existing = await prisma.emailBatch.findUnique({
      where: { userId_idempotencyKey: { userId, idempotencyKey: key } },
      include: { emails: { select: { toEmail: true } } },
    });
    if (!existing) return null;
    const sameRecipients =
      existing.emails.length === input.recipients.length &&
      existing.emails.map((e) => e.toEmail).sort().join('\n') === [...input.recipients].sort().join('\n');
    const same =
      sameRecipients &&
      existing.subject === input.subject &&
      existing.body === input.body &&
      existing.startAt.getTime() === input.scheduledAt.getTime() &&
      // An omitted delay is not compared: its effective value depends on the configuration at
      // creation time (and was stored as 0 before Phase 5), so a recomputed value may differ.
      (input.delayBetweenMs === undefined ||
        existing.delayBetweenMs === input.delayBetweenMs ||
        existing.delayBetweenMs === effectiveBatchDelay(input.delayBetweenMs, rateLimits)) &&
      (input.hourlyLimit === undefined || input.hourlyLimit === existing.hourlyLimit) &&
      (input.senderId === undefined || input.senderId === existing.senderId);
    if (!same) {
      throw new AppError(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different request');
    }
    return getBatch(userId, existing.id);
  }

  /** Publishes jobs right away; on any failure the unpublished outbox rows are retried by the worker's relay. */
  async function publishNow(context: Record<string, string>, jobs: EmailToEnqueue[], outboxIds: bigint[], replaceFinished: boolean): Promise<void> {
    try {
      await withTimeout(enqueuer.enqueue(jobs, { replaceFinished }), ENQUEUE_TIMEOUT_MS, 'Enqueue');
      await prisma.outboxMessage.updateMany({ where: { id: { in: outboxIds }, publishedAt: null }, data: { publishedAt: new Date() } });
    } catch (err) {
      logger.warn({ err, ...context }, 'Immediate enqueue failed; the outbox relay will publish these jobs');
    }
  }

  async function ownedEmailStatus(userId: string, emailId: string): Promise<EmailStatus> {
    const email = await prisma.email.findUnique({ where: { id: emailId }, select: { userId: true, status: true } });
    if (!email || email.userId !== userId) throw notFound('Email');
    return email.status;
  }

  /** Cancels an email that has not started sending. A worker run that loses this race skips the email. */
  async function cancelEmail(userId: string, emailId: string) {
    const status = await ownedEmailStatus(userId, emailId);
    const cancelled =
      (status === 'SCHEDULED' || status === 'DEFERRED') &&
      (await prisma.$transaction(async (tx) => {
        const result = await tx.email.updateMany({
          where: { id: emailId, userId, status },
          data: { status: 'CANCELLED', nextAttemptAt: null, leaseUntil: null },
        });
        if (result.count === 0) return false;
        await tx.emailEvent.create({ data: { emailId, type: 'cancelled', fromStatus: status, toStatus: 'CANCELLED' } });
        return true;
      }));
    if (!cancelled) {
      const current = await ownedEmailStatus(userId, emailId);
      throw new AppError(409, 'EMAIL_NOT_CANCELLABLE', `Only scheduled emails can be cancelled (status: ${current})`);
    }
    try {
      await withTimeout(enqueuer.discard([emailId]), ENQUEUE_TIMEOUT_MS, 'Discard');
    } catch (err) {
      logger.warn({ err, emailId }, 'Could not remove the cancelled job; the worker will skip it');
    }
    return getEmail(userId, emailId);
  }

  /**
   * Re-schedules a FAILED or UNKNOWN email for immediate sending with a fresh attempt budget.
   * Retrying an UNKNOWN email is the user's explicit decision and may deliver a duplicate.
   */
  async function retryEmail(userId: string, emailId: string) {
    const status = await ownedEmailStatus(userId, emailId);
    const sendAt = new Date();
    const outboxId =
      (status === 'FAILED' || status === 'UNKNOWN') &&
      (await prisma.$transaction(async (tx) => {
        const before = await tx.email.findUniqueOrThrow({ where: { id: emailId }, select: { attempts: true, lastError: true } });
        const result = await tx.email.updateMany({
          where: { id: emailId, userId, status },
          data: { status: 'SCHEDULED', attempts: 0, nextAttemptAt: sendAt, lastError: null, leaseUntil: null },
        });
        if (result.count === 0) return null;
        await tx.emailEvent.create({
          data: {
            emailId, type: 'manual_retry', fromStatus: status, toStatus: 'SCHEDULED',
            detail: { previousAttempts: before.attempts, previousError: before.lastError },
          },
        });
        const outbox = await tx.outboxMessage.create({ data: { kind: 'ENQUEUE_EMAIL', payload: { emailId } }, select: { id: true } });
        return outbox.id;
      }));
    if (!outboxId) {
      const current = await ownedEmailStatus(userId, emailId);
      throw new AppError(409, 'EMAIL_NOT_RETRYABLE', `Only failed or unknown emails can be retried (status: ${current})`);
    }
    // The previous run's finished job has the same id, so it is replaced.
    await publishNow({ emailId }, [{ emailId, sendAt }], [outboxId], true);
    return getEmail(userId, emailId);
  }

  async function createBatch(
    userId: string,
    input: CreateBatchRequest,
    idempotencyKey?: string,
  ): Promise<{ batch: BatchDetailDto; created: boolean }> {
    if (idempotencyKey) {
      const previous = await replay(userId, idempotencyKey, input);
      if (previous) return { batch: previous, created: false };
    }
    const sender = await resolveSender(userId, input.senderId);
    const senderLimit = senderWindowLimit(sender.hourlyLimit, rateLimits);
    if (input.hourlyLimit !== undefined && input.hourlyLimit > senderLimit) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Request validation failed', [
        { path: 'hourlyLimit', message: `Must not exceed this sender's limit of ${senderLimit} per window` },
      ]);
    }
    const delayBetweenMs = effectiveBatchDelay(input.delayBetweenMs, rateLimits);
    const hourlyLimit = input.hourlyLimit ?? senderLimit;
    // Emails are planned in recipient order, one gap apart; the worker's rate limiter may defer them further.
    const plannedAt = (index: number) => new Date(input.scheduledAt.getTime() + index * delayBetweenMs);

    let saved: { batchId: string; jobs: EmailToEnqueue[]; outboxIds: bigint[] };
    try {
      // Batch, emails, audit events and outbox rows commit together or not at all.
      saved = await prisma.$transaction(
        async (tx) => {
          const batch = await tx.emailBatch.create({
            data: {
              userId,
              senderId: sender.id,
              subject: input.subject,
              body: input.body,
              startAt: input.scheduledAt,
              delayBetweenMs,
              hourlyLimit,
              recipientCount: input.recipients.length,
              idempotencyKey: idempotencyKey ?? null,
            },
          });
          const emails = await tx.email.createManyAndReturn({
            data: input.recipients.map((toEmail, index) => ({
              batchId: batch.id,
              userId,
              senderId: sender.id,
              toEmail,
              scheduledAt: plannedAt(index),
            })),
            select: { id: true, scheduledAt: true },
          });
          await tx.emailEvent.createMany({
            data: emails.map((e) => ({ emailId: e.id, type: 'scheduled', toStatus: 'SCHEDULED' as const })),
          });
          const outbox = await tx.outboxMessage.createManyAndReturn({
            data: emails.map((e) => ({ kind: 'ENQUEUE_EMAIL' as const, payload: { emailId: e.id } })),
            select: { id: true },
          });
          return {
            batchId: batch.id,
            jobs: emails.map((e) => ({ emailId: e.id, sendAt: e.scheduledAt })),
            outboxIds: outbox.map((o) => o.id),
          };
        },
        { timeout: 30_000 },
      );
    } catch (err) {
      // Two concurrent requests with the same key: the loser returns the winner's batch.
      if (idempotencyKey && isUniqueViolation(err)) {
        const previous = await replay(userId, idempotencyKey, input);
        if (previous) return { batch: previous, created: false };
      }
      throw err;
    }

    await publishNow({ batchId: saved.batchId }, saved.jobs, saved.outboxIds, false);
    logger.info({ batchId: saved.batchId, recipients: saved.jobs.length }, 'Batch scheduled');
    return { batch: await getBatch(userId, saved.batchId), created: true };
  }

  async function getBatch(userId: string, batchId: string): Promise<BatchDetailDto> {
    const batch = assertOwned(
      await prisma.emailBatch.findUnique({
        where: { id: batchId },
        include: {
          sender: senderSummary,
          emails: { include: emailWithSubject, orderBy: [{ scheduledAt: 'asc' }, { toEmail: 'asc' }] },
        },
      }),
      userId,
      'Batch',
    );
    const counts = emptyCounts();
    for (const email of batch.emails) counts[email.status] += 1;
    return {
      id: batch.id,
      subject: batch.subject,
      body: batch.body,
      scheduledAt: batch.startAt,
      recipientCount: batch.recipientCount,
      delayBetweenMs: batch.delayBetweenMs,
      hourlyLimit: batch.hourlyLimit,
      sender: batch.sender,
      statusCounts: counts,
      createdAt: batch.createdAt,
      emails: batch.emails.map(toEmailDto),
    };
  }

  async function listBatches(userId: string, { page, pageSize }: Pagination): Promise<Page<BatchSummaryDto>> {
    const [batches, total] = await Promise.all([
      prisma.emailBatch.findMany({
        where: { userId },
        include: { sender: senderSummary },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.emailBatch.count({ where: { userId } }),
    ]);
    const counts = await statusCounts(batches.map((b) => b.id));
    return {
      items: batches.map((b) => ({
        id: b.id,
        subject: b.subject,
        scheduledAt: b.startAt,
        recipientCount: b.recipientCount,
        delayBetweenMs: b.delayBetweenMs,
        hourlyLimit: b.hourlyLimit,
        sender: b.sender,
        statusCounts: counts.get(b.id) ?? emptyCounts(),
        createdAt: b.createdAt,
      })),
      page,
      pageSize,
      total,
    };
  }

  async function listEmails(
    userId: string,
    filter: Pagination & { statuses?: EmailStatus[]; order: 'asc' | 'desc' },
  ): Promise<Page<EmailDto>> {
    const where = { userId, ...(filter.statuses?.length ? { status: { in: filter.statuses } } : {}) };
    const [emails, total] = await Promise.all([
      prisma.email.findMany({
        where,
        include: emailWithSubject,
        orderBy: [{ scheduledAt: filter.order }, { id: filter.order }],
        skip: (filter.page - 1) * filter.pageSize,
        take: filter.pageSize,
      }),
      prisma.email.count({ where }),
    ]);
    return { items: emails.map(toEmailDto), page: filter.page, pageSize: filter.pageSize, total };
  }

  async function getEmail(userId: string, emailId: string): Promise<EmailDto & { events: EmailEventDto[] }> {
    const email = await prisma.email.findUnique({
      where: { id: emailId },
      include: { ...emailWithSubject, events: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
    });
    if (!email || email.userId !== userId) throw notFound('Email');
    return {
      ...toEmailDto(email),
      events: email.events.map(({ type, fromStatus, toStatus, detail, createdAt }) => ({ type, fromStatus, toStatus, detail, createdAt })),
    };
  }

  return { createBatch, getBatch, listBatches, listEmails, getEmail, cancelEmail, retryEmail };
}

export { EMAIL_STATUSES };
