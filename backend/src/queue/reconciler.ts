import type { PrismaClient } from '../lib/database.js';
import type { Logger } from '../lib/logger.js';
import { createPeriodicTask, type PeriodicTask } from '../lib/periodic.js';
import { expireStaleClaims } from '../domain/email-lifecycle.js';
import type { SendSlotLimiter } from '../rate-limit/send-slot-limiter.js';
import { emailJobId, type EmailEnqueuer } from './email-queue.js';
import { notificationJobId, type NotificationEnqueuer } from './notification-queue.js';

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
  /** Used to release the reservation bindings of emails whose worker died mid-send. */
  limiter?: Pick<SendSlotLimiter, 'release'>;
  /** Re-queues rate-limit notifications whose job never reached Redis (or was lost). */
  notifications?: { queue: QueueInspector; enqueuer: NotificationEnqueuer; maxAgeMs?: number };
  now?: () => number;
  pageSize?: number;
}

export interface ReconcileResult {
  /** Emails left PROCESSING by a dead worker, now UNKNOWN. */
  expired: number;
  /** SCHEDULED or DEFERRED emails whose job was missing from Redis and has been re-created. */
  requeued: number;
  /** PENDING rate-limit events whose notification job was missing and has been re-created. */
  notificationsRequeued: number;
}

/**
 * Makes Redis agree with PostgreSQL (the source of truth). Runs when the worker starts and then
 * periodically: recovers from Redis data loss and from workers that died mid-send.
 */
export function createReconciler({ prisma, queue, enqueuer, logger, limiter, notifications, now = Date.now, pageSize = 500 }: ReconcilerOptions) {
  async function reconcile(): Promise<ReconcileResult> {
    const expiredClaims = await expireStaleClaims(prisma, now());
    for (const claim of expiredClaims) {
      try {
        await limiter?.release({ emailId: claim.id, senderId: claim.senderId, batchId: claim.batchId }, { mode: 'consume' });
      } catch (err) {
        logger.warn({ err, emailId: claim.id }, 'Could not release rate-limit reservation');
      }
    }
    const expired = expiredClaims.length;

    let requeued = 0;
    let cursor: string | undefined;
    for (;;) {
      const emails = await prisma.email.findMany({
        // DEFERRED emails keep their future next_attempt_at as the job's send time.
        where: { status: { in: ['SCHEDULED', 'DEFERRED'] } },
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

    let notificationsRequeued = 0;
    if (notifications) {
      const pending = await prisma.rateLimitEvent.findMany({
        where: { notificationStatus: 'PENDING', createdAt: { gte: new Date(now() - (notifications.maxAgeMs ?? 24 * 3600_000)) } },
        select: { id: true, senderId: true, windowStart: true },
        orderBy: { id: 'asc' },
        take: pageSize,
      });
      for (const event of pending) {
        const windowStartMs = event.windowStart.getTime();
        // Only a missing job is re-created: an existing one (even finished) has already been handled.
        if ((await notifications.queue.getJobState(notificationJobId(event.senderId, windowStartMs))) !== 'unknown') continue;
        await notifications.enqueuer.enqueue({ id: event.id, senderId: event.senderId, windowStartMs });
        notificationsRequeued += 1;
      }
    }

    if (expired || requeued || notificationsRequeued) logger.warn({ expired, requeued, notificationsRequeued }, 'Reconciler repaired queue state');
    else logger.debug('Reconciler: queue state consistent');
    return { expired, requeued, notificationsRequeued };
  }

  const task: PeriodicTask = createPeriodicTask('reconciler', async () => void (await reconcile()), logger);
  return { reconcile, start: task.start, stop: task.stop };
}
