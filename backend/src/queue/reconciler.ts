import type { PrismaClient } from '../lib/database.js';
import type { Logger } from '../lib/logger.js';
import { createPeriodicTask, type PeriodicTask } from '../lib/periodic.js';
import { expireStaleClaims } from '../domain/email-lifecycle.js';
import { emailJobId, type EmailEnqueuer } from './email-queue.js';

/** Job states in which BullMQ will still run the job by itself. */
const PENDING_STATES = new Set(['delayed', 'waiting', 'active', 'prioritized', 'waiting-children']);

export interface QueueInspector {
  getJobState(jobId: string): Promise<string>;
}

export interface ReconcilerOptions {
  prisma: PrismaClient;
  queue: QueueInspector;
  enqueuer: EmailEnqueuer;
  logger: Logger;
  now?: () => number;
  pageSize?: number;
}

export interface ReconcileResult {
  /** Emails left PROCESSING by a dead worker, now UNKNOWN. */
  expired: number;
  /** SCHEDULED emails whose job was missing from Redis and has been re-created. */
  requeued: number;
}

/**
 * Makes Redis agree with PostgreSQL (the source of truth). Runs when the worker starts and then
 * periodically: recovers from Redis data loss and from workers that died mid-send.
 */
export function createReconciler({ prisma, queue, enqueuer, logger, now = Date.now, pageSize = 500 }: ReconcilerOptions) {
  async function reconcile(): Promise<ReconcileResult> {
    const expired = (await expireStaleClaims(prisma, now())).length;

    let requeued = 0;
    let cursor: string | undefined;
    for (;;) {
      const emails = await prisma.email.findMany({
        where: { status: 'SCHEDULED' },
        select: { id: true, scheduledAt: true, nextAttemptAt: true },
        orderBy: { id: 'asc' },
        take: pageSize,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (emails.length === 0) break;
      cursor = emails[emails.length - 1]!.id;

      const states = await Promise.all(emails.map((e) => queue.getJobState(emailJobId(e.id))));
      const missing = emails.filter((_, i) => !PENDING_STATES.has(states[i]!));
      if (missing.length > 0) {
        await enqueuer.enqueue(missing.map((e) => ({ emailId: e.id, sendAt: e.nextAttemptAt ?? e.scheduledAt })));
        requeued += missing.length;
      }
      if (emails.length < pageSize) break;
    }

    if (expired || requeued) logger.warn({ expired, requeued }, 'Reconciler repaired queue state');
    else logger.debug('Reconciler: queue state consistent');
    return { expired, requeued };
  }

  const task: PeriodicTask = createPeriodicTask('reconciler', async () => void (await reconcile()), logger);
  return { reconcile, start: task.start, stop: task.stop };
}
