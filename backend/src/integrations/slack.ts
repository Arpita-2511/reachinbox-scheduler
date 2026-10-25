import { WebAPIHTTPError, WebAPIPlatformError, WebAPIRateLimitedError, WebAPIRequestError, WebClient } from '@slack/web-api';
import type { SlackOAuthConfig } from '../config/env.js';

/** Bot scopes requested at install. `incoming-webhook` makes Slack ask the user to pick a channel. */
export const SLACK_BOT_SCOPES = ['chat:write', 'incoming-webhook'];
export const SLACK_AUTHORIZE_URL = 'https://slack.com/oauth/v2/authorize';

/**
 * - revoked: the installation no longer works (token revoked or invalid); reconnecting is required.
 * - channel: the token works but cannot post to the stored channel.
 * - transient: try again later (rate limit, network, Slack 5xx).
 * - permanent: anything else; retrying will not help.
 */
export type SlackFailureKind = 'revoked' | 'channel' | 'transient' | 'permanent';

const REVOKED_ERRORS = new Set(['token_revoked', 'invalid_auth', 'account_inactive', 'not_authed', 'token_expired', 'no_permission', 'missing_scope']);
const CHANNEL_ERRORS = new Set(['not_in_channel', 'channel_not_found', 'is_archived']);

/** A Slack failure with a safe, short description: never the token, never request bodies. */
export class SlackError extends Error {
  constructor(readonly kind: SlackFailureKind, readonly slackCode: string) {
    super(`Slack ${kind}: ${slackCode}`);
    this.name = 'SlackError';
  }
}

export function classifySlackError(err: unknown): SlackError {
  if (err instanceof SlackError) return err;
  if (err instanceof WebAPIPlatformError) {
    const code = String(err.data.error);
    if (REVOKED_ERRORS.has(code)) return new SlackError('revoked', code);
    if (CHANNEL_ERRORS.has(code)) return new SlackError('channel', code);
    if (code === 'ratelimited' || code === 'internal_error' || code === 'fatal_error' || code === 'service_unavailable') return new SlackError('transient', code);
    return new SlackError('permanent', code);
  }
  if (err instanceof WebAPIRateLimitedError) return new SlackError('transient', 'rate_limited');
  if (err instanceof WebAPIRequestError) return new SlackError('transient', 'request_failed');
  if (err instanceof WebAPIHTTPError) return new SlackError(err.statusCode >= 500 || err.statusCode === 429 ? 'transient' : 'permanent', `http_${err.statusCode}`);
  return new SlackError('transient', 'unexpected_error');
}

export interface SlackInstallation {
  teamId: string;
  teamName: string;
  botToken: string;
  scopes: string;
  channelId: string | null;
  channelName: string | null;
  webhookUrl: string | null;
}

export interface SlackClientOptions {
  /** Test-only: a local fake Slack, e.g. http://127.0.0.1:1234/api/ */
  apiUrl?: string;
}

function client(token: string | undefined, options: SlackClientOptions): WebClient {
  // No library retries or queueing: BullMQ owns retries for deliveries, and API calls fail fast.
  return new WebClient(token, {
    ...(options.apiUrl ? { slackApiUrl: options.apiUrl } : {}),
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
    timeout: 10_000,
  });
}

/** OAuth half, used by the API: exchanges the authorization code for a bot installation. */
export function createSlackOAuth(config: SlackOAuthConfig, options: SlackClientOptions = {}) {
  return {
    authorizeUrl(state: string): string {
      const url = new URL(SLACK_AUTHORIZE_URL);
      url.searchParams.set('client_id', config.clientId);
      url.searchParams.set('scope', SLACK_BOT_SCOPES.join(','));
      url.searchParams.set('redirect_uri', config.redirectUrl);
      url.searchParams.set('state', state);
      return url.toString();
    },

    async exchangeCode(code: string): Promise<SlackInstallation> {
      let result;
      try {
        result = await client(undefined, options).oauth.v2.access({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          code,
          redirect_uri: config.redirectUrl,
        });
      } catch (err) {
        throw classifySlackError(err);
      }
      if (!result.access_token || result.token_type !== 'bot' || !result.team?.id) throw new SlackError('permanent', 'incomplete_installation');
      return {
        teamId: result.team.id,
        teamName: result.team.name ?? result.team.id,
        botToken: result.access_token,
        scopes: result.scope ?? '',
        channelId: result.incoming_webhook?.channel_id ?? null,
        channelName: result.incoming_webhook?.channel ?? null,
        webhookUrl: result.incoming_webhook?.url ?? null,
      };
    },
  };
}
export type SlackOAuth = ReturnType<typeof createSlackOAuth>;

/** Delivery half, used by the worker and the test endpoint. Needs only the stored installation. */
export function createSlackMessenger(options: SlackClientOptions = {}) {
  return {
    async postMessage(botToken: string, channelId: string, text: string): Promise<void> {
      try {
        await client(botToken, options).chat.postMessage({ channel: channelId, text, unfurl_links: false, unfurl_media: false });
      } catch (err) {
        throw classifySlackError(err);
      }
    },

    /** Incoming webhooks post to the channel chosen at install (used if the bot cannot post there). */
    async postWebhook(webhookUrl: string, text: string): Promise<void> {
      let res: Response;
      try {
        res = await fetch(webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(10_000) });
      } catch {
        throw new SlackError('transient', 'webhook_request_failed');
      }
      if (res.ok) return;
      // 403/404/410 from a webhook mean it was removed or revoked.
      if ([403, 404, 410].includes(res.status)) throw new SlackError('revoked', `webhook_http_${res.status}`);
      throw new SlackError(res.status >= 500 || res.status === 429 ? 'transient' : 'permanent', `webhook_http_${res.status}`);
    },

    async revoke(botToken: string): Promise<void> {
      try {
        await client(botToken, options).auth.revoke();
      } catch (err) {
        throw classifySlackError(err);
      }
    },
  };
}
export type SlackMessenger = ReturnType<typeof createSlackMessenger>;
