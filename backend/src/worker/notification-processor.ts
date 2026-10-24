import type { PrismaClient } from '../lib/database.js';
import type { Logger } from '../lib/logger.js';

export type NotificationOutcome = 'skipped_not_connected' | 'pending_delivery' | 'already_handled';

/**
 * Handles one rate-limit notification. Phase 5 decides only whether there is anyone to notify:
 * - no Slack connection for the sender's user: the event becomes SKIPPED (SLACK-04: no error, no retry);
 * - a connection exists: actual Slack delivery is Phase 6, so the event stays PENDING and is never
 *   marked SENT here.
 */
export function createNotificationProcessor({ prisma, logger }: { prisma: PrismaClient; logger: Logger }) {
  return async function processNotification(eventId: bigint): Promise<NotificationOutcome> {
    const event = await prisma.rateLimitEvent.findUnique({
      where: { id: eventId },
      select: { id: true, notificationStatus: true, windowStart: true, limitValue: true, sender: { select: { id: true, userId: true } } },
    });
    if (!event || event.notificationStatus !== 'PENDING') return 'already_handled';

    const connection = await prisma.slackConnection.findUnique({ where: { userId: event.sender.userId }, select: { id: true } });
    if (!connection) {
      await prisma.rateLimitEvent.updateMany({
        where: { id: event.id, notificationStatus: 'PENDING' },
        data: { notificationStatus: 'SKIPPED', notificationError: 'Slack not connected' },
      });
      logger.warn({ senderId: event.sender.id, window: event.windowStart }, 'Slack not connected; notification skipped');
      return 'skipped_not_connected';
    }

    // Phase 6 sends the Slack message here and only then marks the event SENT.
    logger.info({ senderId: event.sender.id, window: event.windowStart }, 'Slack connected; message delivery is not implemented yet (Phase 6); notification left pending');
    return 'pending_delivery';
  };
}
