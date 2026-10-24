import type { PrismaClient } from '../lib/database.js';
import type { Logger } from '../lib/logger.js';
import type { NotificationEnqueuer } from '../queue/notification-queue.js';
import type { SenderLimitReached } from '../worker/email-send-processor.js';

/**
 * Records that a sender's limit was reached for a window and queues its notification (SLACK-03).
 * Idempotent under concurrent workers: the unique (sender, window) constraint lets exactly one
 * insert succeed, and only that caller queues the notification. If queueing fails, the event row
 * stays PENDING and the reconciler queues it later, so a notification is never silently lost.
 */
export function createSenderLimitRecorder(prisma: PrismaClient, notifications: NotificationEnqueuer, logger: Logger) {
  return async function recordSenderLimitReached(event: SenderLimitReached): Promise<void> {
    const windowStart = new Date(event.windowStartMs);
    const inserted = await prisma.rateLimitEvent.createMany({
      data: [{ senderId: event.senderId, windowStart, limitValue: event.limit }],
      skipDuplicates: true, // ON CONFLICT DO NOTHING
    });
    if (inserted.count === 0) return; // already recorded by this or another worker

    const row = await prisma.rateLimitEvent.findUniqueOrThrow({
      where: { senderId_windowStart: { senderId: event.senderId, windowStart } },
      select: { id: true },
    });
    logger.info(
      { senderId: event.senderId, window: windowStart, limit: event.limit, nextWindow: new Date(event.nextWindowStartMs) },
      'Sender limit reached for window; notification queued',
    );
    try {
      await notifications.enqueue({ id: row.id, senderId: event.senderId, windowStartMs: event.windowStartMs });
    } catch (err) {
      logger.warn({ err, senderId: event.senderId }, 'Could not queue rate-limit notification; the reconciler will retry');
    }
  };
}
