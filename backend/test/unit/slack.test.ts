import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WebAPIHTTPError, WebAPIPlatformError, WebAPIRateLimitedError, WebAPIRequestError } from '@slack/web-api';
import { rateLimitMessage } from '../../src/domain/slack-connections.js';
import { classifySlackError, createSlackOAuth, SlackError } from '../../src/integrations/slack.js';

const platform = (error: string) => new WebAPIPlatformError({ ok: false, error } as never);

describe('classifySlackError', () => {
  it('recognises a revoked or invalid installation', () => {
    for (const code of ['token_revoked', 'invalid_auth', 'account_inactive', 'not_authed']) {
      assert.equal(classifySlackError(platform(code)).kind, 'revoked', code);
    }
  });

  it('separates channel problems, temporary failures and permanent errors', () => {
    assert.equal(classifySlackError(platform('not_in_channel')).kind, 'channel');
    assert.equal(classifySlackError(platform('channel_not_found')).kind, 'channel');
    assert.equal(classifySlackError(platform('ratelimited')).kind, 'transient');
    assert.equal(classifySlackError(new WebAPIRateLimitedError(30)).kind, 'transient');
    assert.equal(classifySlackError(new WebAPIRequestError(new Error('ECONNRESET'))).kind, 'transient');
    assert.equal(classifySlackError(new WebAPIHTTPError(503, 'Service Unavailable', {})).kind, 'transient');
    assert.equal(classifySlackError(new WebAPIHTTPError(400, 'Bad Request', {})).kind, 'permanent');
    assert.equal(classifySlackError(platform('msg_too_long')).kind, 'permanent');
  });

  it('keeps only the Slack error code: no token or request details', () => {
    const err = classifySlackError(platform('invalid_auth'));
    assert.ok(err instanceof SlackError);
    assert.equal(err.message, 'Slack revoked: invalid_auth');
  });
});

describe('Slack authorize URL', () => {
  it('requests the bot scopes with the configured redirect URL and the given state', () => {
    const oauth = createSlackOAuth({ clientId: '1.2', clientSecret: 'fake', redirectUrl: 'https://example.ngrok-free.dev/api/slack/callback' });
    const url = new URL(oauth.authorizeUrl('state-123'));
    assert.equal(url.origin + url.pathname, 'https://slack.com/oauth/v2/authorize');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      client_id: '1.2', scope: 'chat:write,incoming-webhook', redirect_uri: 'https://example.ngrok-free.dev/api/slack/callback', state: 'state-123',
    });
    assert.ok(!url.toString().includes('fake'), 'the client secret never appears in the browser URL');
  });
});

describe('rateLimitMessage', () => {
  it('names the sender, the limit, the window and when sending resumes', () => {
    const text = rateLimitMessage({ displayName: 'Sales', fromEmail: 'sales@example.com' }, 50, new Date('2026-10-25T10:00:00.000Z'), 3_600_000);
    assert.match(text, /\*Sales\* \(sales@example\.com\)/);
    assert.match(text, /limit of 50 emails/);
    assert.match(text, /window starting 2026-10-25T10:00:00\.000Z/);
    assert.match(text, /next send window starts 2026-10-25T11:00:00\.000Z/);
    assert.match(text, /deferred, not dropped/);
  });
});
