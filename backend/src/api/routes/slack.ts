import { Router, type Request, type RequestHandler } from 'express';
import type { AppConfig } from '../../config/env.js';
import { disconnectSlack, getSlackStatus, saveSlackInstallation, sendSlackMessage } from '../../domain/slack-connections.js';
import type { SecretBox } from '../../lib/crypto.js';
import type { PrismaClient } from '../../lib/database.js';
import { AppError, unauthenticated } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import { SlackError, type SlackMessenger, type SlackOAuth } from '../../integrations/slack.js';
import type { SlackStateStore } from '../../integrations/slack-oauth-state.js';

export interface SlackRouterDeps {
  prisma: PrismaClient;
  config: Pick<AppConfig, 'appOrigin'>;
  logger: Logger;
  secretBox: SecretBox;
  oauth: SlackOAuth;
  messenger: SlackMessenger;
  states: SlackStateStore;
  requireAuth: RequestHandler;
}

export const SLACK_TEST_MESSAGE = ':white_check_mark: *ReachInbox:* Slack notifications are connected. You will be told here when a sender reaches its hourly limit.';

function userId(req: Request): string {
  if (!req.user) throw unauthenticated();
  return req.user.id;
}

const queryString = (value: unknown) => (typeof value === 'string' ? value : undefined);

/**
 * "Connect Slack" (SLACK-01/02/06) and the test message.
 * The OAuth callback is the only unauthenticated route: Slack sends the browser to the public
 * (ngrok) host, where the app's session cookie is not sent, so the single-use server-side state
 * identifies the user. If a session is present it must belong to the same user.
 */
export function slackRouter({ prisma, config, logger, secretBox, oauth, messenger, states, requireAuth }: SlackRouterDeps): Router {
  const router = Router();
  const finish = (res: Parameters<RequestHandler>[1], outcome: 'connected' | 'denied' | 'error') =>
    res.redirect(`${config.appOrigin}/settings?slack=${outcome}`);

  router.get('/slack', requireAuth, async (req, res) => {
    res.json({ slack: await getSlackStatus(prisma, userId(req)) });
  });

  // Browser navigation: starts the Slack install for the signed-in user.
  router.get('/slack/install', requireAuth, async (req, res) => {
    res.redirect(oauth.authorizeUrl(await states.issue(userId(req))));
  });

  router.get('/slack/callback', async (req, res) => {
    const state = queryString(req.query.state);
    // Consumed first, whatever the outcome, so a state can never be used twice.
    const stateUser = state ? await states.consume(state) : null;
    if (!stateUser) {
      logger.warn({ reason: 'invalid_state' }, 'Slack connection failed');
      return finish(res, 'error');
    }
    if (req.session.userId && req.session.userId !== stateUser) {
      logger.warn({ reason: 'session_user_mismatch' }, 'Slack connection failed');
      return finish(res, 'error');
    }
    const slackError = queryString(req.query.error);
    if (slackError) {
      logger.warn({ reason: slackError === 'access_denied' ? 'access_denied' : 'slack_error' }, 'Slack connection not completed');
      return finish(res, slackError === 'access_denied' ? 'denied' : 'error');
    }
    const code = queryString(req.query.code);
    if (!code || !(await prisma.user.findUnique({ where: { id: stateUser }, select: { id: true } }))) {
      logger.warn({ reason: code ? 'unknown_user' : 'missing_code' }, 'Slack connection failed');
      return finish(res, 'error');
    }

    let install;
    try {
      install = await oauth.exchangeCode(code);
    } catch (err) {
      logger.warn({ reason: err instanceof SlackError ? err.slackCode : 'exchange_failed' }, 'Slack connection failed');
      return finish(res, 'error');
    }
    await saveSlackInstallation(prisma, secretBox, stateUser, install);
    logger.info({ userId: stateUser, teamId: install.teamId, channelId: install.channelId }, 'Slack connected');
    finish(res, 'connected');
  });

  router.delete('/slack', requireAuth, async (req, res) => {
    await disconnectSlack(prisma, secretBox, messenger, logger, userId(req));
    res.status(204).end();
  });

  router.post('/slack/test', requireAuth, async (req, res) => {
    let outcome;
    try {
      outcome = await sendSlackMessage(prisma, secretBox, messenger, logger, userId(req), SLACK_TEST_MESSAGE);
    } catch (err) {
      if (!(err instanceof SlackError)) throw err;
      if (err.kind === 'revoked') throw new AppError(409, 'SLACK_REVOKED', 'Slack access was revoked; connect Slack again');
      if (err.kind === 'transient') throw new AppError(503, 'SLACK_UNAVAILABLE', 'Slack is temporarily unavailable; try again shortly');
      throw new AppError(502, 'SLACK_DELIVERY_FAILED', 'Slack did not accept the message');
    }
    if (outcome.kind === 'not_connected') throw new AppError(409, 'SLACK_NOT_CONNECTED', 'Slack is not connected');
    res.json({ sent: true, via: outcome.via });
  });

  return router;
}
