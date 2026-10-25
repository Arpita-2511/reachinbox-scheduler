import type { SecretBox } from '../lib/crypto.js';
import type { PrismaClient } from '../lib/database.js';
import type { Logger } from '../lib/logger.js';
import { rateLimitMessage, sendSlackMessage } from '../domain/slack-connections.js';
import { SlackError, type SlackMessenger } from '../integrations/slack.js';

export type NotificationOutcome = 'sent' | 'skipped_not_connected' | 'failed' | 'already_handled';

export interface NotificationProcessorDeps {
  prisma: PrismaClient;
  logger: Logger;
  secretBox: SecretBox;
  messenger: SlackMessenger;
  /** Rate-limit window length, to tell the user when sending resumes. */
  windowMs: number;
}

/**
 * Delivers one rate-limit notification (SLACK-03/04/05):
 * - only a PENDING event is handled, so a repeated or re-queued job never sends twice once recorded;
 * - no Slack connection → SKIPPED; Slack revoked the token → FAILED (connection removed); no crash either way;
 * - a temporary Slack failure throws so BullMQ retries; on the last attempt the event is marked FAILED;
 * - the connection is looked up per job, so connecting Slack while the worker runs takes effect at once.
 */
export function createNotificationProcessor({ prisma, logger, secretBox, messenger, windowMs }: NotificationProcessorDeps) {
  const finish = async (id: bigint, status: 'SENT' | 'SKIPPED' | 'FAILED', error: string | null) => {
    await prisma.rateLimitEvent.updateMany({
      where: { id, notificationStatus: 'PENDING' },
      data: { notificationStatus: status, notificationError: error, ...(status === 'SENT' ? { notifiedAt: new Date() } : {}) },
    });
  };

  return async function processNotification(eventId: bigint, options: { finalAttempt?: boolean } = {}): Promise<NotificationOutcome> {
    const event = await prisma.rateLimitEvent.findUnique({
      where: { id: eventId },
      select: {
        id: true, notificationStatus: true, windowStart: true, limitValue: true,
        sender: { select: { id: true, userId: true, displayName: true, fromEmail: true } },
      },
    });
    if (!event || event.notificationStatus !== 'PENDING') return 'already_handled';
    const context = { senderId: event.sender.id, window: event.windowStart };

    let delivered;
    try {
      delivered = await sendSlackMessage(prisma, secretBox, messenger, logger, event.sender.userId, rateLimitMessage(event.sender, event.limitValue, event.windowStart, windowMs));
    } catch (err) {
      const slack = err instanceof SlackError ? err : null;
      if (slack?.kind === 'transient' && !options.finalAttempt) {
        logger.warn({ ...context, reason: slack.slackCode }, 'Slack temporarily unavailable; notification will be retried');
        throw slack;
      }
      const reason = !slack
        ? 'Slack connection could not be read'
        : slack.kind === 'revoked'
          ? `Slack authorization revoked (${slack.slackCode}); reconnect Slack`
          : `Slack delivery failed (${slack.slackCode})`;
      await finish(event.id, 'FAILED', reason);
      logger.warn({ ...context, reason: slack?.slackCode ?? 'unreadable_connection' }, 'Slack notification failed');
      return 'failed';
    }

    if (delivered.kind === 'not_connected') {
      await finish(event.id, 'SKIPPED', 'Slack not connected');
      logger.warn(context, 'Slack not connected; notification skipped');
      return 'skipped_not_connected';
    }
    await finish(event.id, 'SENT', null);
    logger.info({ ...context, via: delivered.via }, 'Slack notification sent');
    return 'sent';
  };
}
