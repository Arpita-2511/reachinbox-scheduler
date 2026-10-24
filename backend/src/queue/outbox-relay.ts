import { z } from 'zod';
import type { PrismaClient } from '../lib/database.js';
import type { Logger } from '../lib/logger.js';
import { createPeriodicTask } from '../lib/periodic.js';
import type { EmailEnqueuer } from './email-queue.js';

const payloadSchema = z.object({ emailId: z.uuid() });

export interface OutboxRelayOptions {
  prisma: PrismaClient;
  enqueuer: EmailEnqueuer;
  logger: Logger;
  batchSize?: number;
  /** Wait before retrying rows whose publication failed. */
  retryDelayMs?: number;
}

/**
 * Publishes outbox rows that were committed but never reached BullMQ (for example, the API crashed
 * or Redis was down right after the batch was saved). This is a recovery loop, not a scheduler:
 * send times still come only from BullMQ job delays.
 */
export function createOutboxRelay({ prisma, enqueuer, logger, batchSize = 100, retryDelayMs = 10_000 }: OutboxRelayOptions) {
  /** Publishes one batch of pending rows. Returns how many rows were handled. */
  async function publishPending(): Promise<number> {
    return prisma.$transaction(
      async (tx) => {
        // SKIP LOCKED lets several worker processes run the relay without handling the same rows.
        const rows = await tx.$queryRaw<{ id: bigint; payload: unknown }[]>`
          SELECT id, payload FROM outbox
          WHERE kind = 'ENQUEUE_EMAIL' AND published_at IS NULL AND available_at <= now()
          ORDER BY id
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED`;
        if (rows.length === 0) return 0;

        const ids = rows.map((r) => r.id);
        const emailIds = rows.flatMap((r) => {
          const parsed = payloadSchema.safeParse(r.payload);
          if (!parsed.success) logger.error({ outboxId: r.id.toString() }, 'Skipping outbox row with invalid payload');
          return parsed.success ? [parsed.data.emailId] : [];
        });
        // Emails that were sent or cancelled meanwhile need no job.
        const emails = await tx.email.findMany({
          where: { id: { in: emailIds }, status: { in: ['SCHEDULED', 'DEFERRED'] } },
          select: { id: true, scheduledAt: true, nextAttemptAt: true },
        });

        try {
          if (emails.length > 0) {
            await enqueuer.enqueue(emails.map((e) => ({ emailId: e.id, sendAt: e.nextAttemptAt ?? e.scheduledAt })));
          }
        } catch (err) {
          await tx.outboxMessage.updateMany({
            where: { id: { in: ids } },
            data: {
              attempts: { increment: 1 },
              lastError: (err instanceof Error ? err.message : String(err)).slice(0, 500),
              availableAt: new Date(Date.now() + retryDelayMs),
            },
          });
          logger.warn({ err, rows: ids.length }, 'Outbox publication failed; will retry');
          return 0;
        }

        await tx.outboxMessage.updateMany({ where: { id: { in: ids } }, data: { publishedAt: new Date() } });
        logger.info({ rows: ids.length, jobs: emails.length }, 'Outbox rows published');
        return rows.length;
      },
      { timeout: 30_000 },
    );
  }

  let stopping = false;
  const task = createPeriodicTask(
    'outbox-relay',
    async () => {
      while (!stopping && (await publishPending()) === batchSize) {
        // keep going while full batches are found
      }
    },
    logger,
  );

  return {
    publishPending,
    start(intervalMs: number) {
      stopping = false;
      task.start(intervalMs);
    },
    async stop() {
      stopping = true;
      await task.stop();
    },
  };
}
