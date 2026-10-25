import type { SecretBox } from '../lib/crypto.js';
import type { PrismaClient } from '../lib/database.js';
import type { Logger } from '../lib/logger.js';
import { SlackError, type SlackInstallation, type SlackMessenger } from '../integrations/slack.js';

/** What the API reports about a user's Slack connection. Tokens are never returned. */
export interface SlackStatusDto {
  connected: boolean;
  teamName: string | null;
  channelName: string | null;
  connectedAt: Date | null;
}

/** Creates or replaces the user's single Slack connection (reconnecting overwrites it). */
export async function saveSlackInstallation(prisma: PrismaClient, box: SecretBox, userId: string, install: SlackInstallation) {
  const data = {
    teamId: install.teamId,
    teamName: install.teamName,
    channelId: install.channelId,
    channelName: install.channelName,
    botTokenEnc: box.encrypt(install.botToken),
    webhookUrlEnc: install.webhookUrl ? box.encrypt(install.webhookUrl) : null,
    scopes: install.scopes,
  };
  return prisma.slackConnection.upsert({ where: { userId }, create: { userId, ...data }, update: data });
}

export async function getSlackStatus(prisma: PrismaClient, userId: string): Promise<SlackStatusDto> {
  const connection = await prisma.slackConnection.findUnique({
    where: { userId },
    select: { teamName: true, channelName: true, updatedAt: true },
  });
  return connection
    ? { connected: true, teamName: connection.teamName, channelName: connection.channelName, connectedAt: connection.updatedAt }
    : { connected: false, teamName: null, channelName: null, connectedAt: null };
}

/**
 * Disconnects: asks Slack to revoke the bot token (best effort), then deletes the stored
 * connection so no further messages are sent. Returns false if there was nothing to disconnect.
 */
export async function disconnectSlack(prisma: PrismaClient, box: SecretBox, messenger: SlackMessenger, logger: Logger, userId: string): Promise<boolean> {
  const connection = await prisma.slackConnection.findUnique({ where: { userId } });
  if (!connection) return false;
  try {
    await messenger.revoke(box.decrypt(connection.botTokenEnc));
  } catch (err) {
    // Already revoked or unreachable: the local deletion below still stops all deliveries.
    logger.warn({ userId, reason: err instanceof SlackError ? err.slackCode : 'unknown' }, 'Slack token revoke failed; removing connection anyway');
  }
  await prisma.slackConnection.deleteMany({ where: { id: connection.id } });
  return true;
}

export type SlackDeliveryOutcome = { kind: 'sent'; via: 'chat.postMessage' | 'webhook' } | { kind: 'not_connected' };

/**
 * Sends a message to the user's connected channel: `chat.postMessage` with the bot token first,
 * the install's incoming webhook if the bot cannot post to that channel.
 * Throws SlackError: 'revoked' (the connection has then been removed: reconnect needed),
 * 'transient' (retry later), or 'permanent'/'channel' (no usable destination).
 * The connection is read on every call, so a connection made while the worker runs is used at once.
 */
export async function sendSlackMessage(
  prisma: PrismaClient,
  box: SecretBox,
  messenger: SlackMessenger,
  logger: Logger,
  userId: string,
  text: string,
): Promise<SlackDeliveryOutcome> {
  const connection = await prisma.slackConnection.findUnique({ where: { userId } });
  if (!connection) return { kind: 'not_connected' };

  const removeRevoked = async (err: SlackError) => {
    // Only this exact connection row: a reconnect that happened meanwhile is kept.
    await prisma.slackConnection.deleteMany({ where: { id: connection.id, updatedAt: connection.updatedAt } });
    logger.warn({ userId, reason: err.slackCode }, 'Slack authorization was revoked; connection removed');
    return err;
  };

  try {
    if (connection.channelId) {
      try {
        await messenger.postMessage(box.decrypt(connection.botTokenEnc), connection.channelId, text);
        return { kind: 'sent', via: 'chat.postMessage' };
      } catch (err) {
        if (!(err instanceof SlackError) || err.kind !== 'channel' || !connection.webhookUrlEnc) throw err;
      }
    }
    if (!connection.webhookUrlEnc) throw new SlackError('channel', 'no_destination');
    await messenger.postWebhook(box.decrypt(connection.webhookUrlEnc), text);
    return { kind: 'sent', via: 'webhook' };
  } catch (err) {
    if (err instanceof SlackError && err.kind === 'revoked') throw await removeRevoked(err);
    throw err;
  }
}

/** Text of the rate-limit alert (SLACK-03): names the sender, the window and the next send time. */
export function rateLimitMessage(sender: { displayName: string; fromEmail: string }, limit: number, windowStart: Date, windowMs: number): string {
  const next = new Date(windowStart.getTime() + windowMs);
  return [
    `:warning: *ReachInbox:* sender *${sender.displayName}* (${sender.fromEmail}) reached its limit of ${limit} emails`,
    `for the window starting ${windowStart.toISOString()}.`,
    `Remaining emails are deferred, not dropped; the next send window starts ${next.toISOString()}.`,
  ].join(' ');
}
