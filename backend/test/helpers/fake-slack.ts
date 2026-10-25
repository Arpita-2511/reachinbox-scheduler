// A local fake of the Slack Web API (OAuth exchange, chat.postMessage, auth.revoke, incoming webhook)
// for tests. Fake credentials only; nothing reaches slack.com.
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export const FAKE_SLACK = {
  clientId: '1111111111.2222222222',
  clientSecret: 'fake-slack-client-secret-for-tests',
  goodCode: 'good-slack-code',
  botToken: 'xoxb-fake-bot-token-for-tests',
  teamId: 'T0FAKE',
  teamName: 'Fake Team',
  channelId: 'C0FAKE',
  channelName: '#reachinbox-alerts',
} as const;

/** How the fake answers chat.postMessage / the webhook. */
export type PostMode = 'ok' | 'revoked' | 'not_in_channel' | 'rate_limited' | 'server_error';

export interface FakeSlack {
  apiUrl: string;
  webhookUrl: string;
  redirectUrl: string;
  postMode: PostMode;
  webhookMode: 'ok' | 'gone';
  exchanges: URLSearchParams[];
  messages: { via: 'chat.postMessage' | 'webhook'; token?: string; channel?: string; text: string }[];
  revoked: string[];
  close(): Promise<void>;
}

export async function startFakeSlack(redirectUrl = 'https://reachinbox.example/api/slack/callback'): Promise<FakeSlack> {
  const state: Omit<FakeSlack, 'close' | 'apiUrl' | 'webhookUrl'> = {
    redirectUrl, postMode: 'ok', webhookMode: 'ok', exchanges: [], messages: [], revoked: [],
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const json = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        res.end(JSON.stringify(payload));
      };
      const form = req.headers['content-type']?.includes('application/json')
        ? new URLSearchParams(Object.entries(JSON.parse(body || '{}')).map(([k, v]) => [k, String(v)]))
        : new URLSearchParams(body);
      const token = req.headers.authorization?.replace(/^Bearer /, '') ?? form.get('token') ?? undefined;
      const path = new URL(req.url ?? '/', 'http://fake').pathname;

      if (path === '/api/oauth.v2.access') {
        state.exchanges.push(form);
        const basic = req.headers.authorization?.startsWith('Basic ')
          ? Buffer.from(req.headers.authorization.slice(6), 'base64').toString().split(':')
          : [form.get('client_id'), form.get('client_secret')];
        if (basic[0] !== FAKE_SLACK.clientId || basic[1] !== FAKE_SLACK.clientSecret) return json(200, { ok: false, error: 'invalid_client_id' });
        if (form.get('code') !== FAKE_SLACK.goodCode) return json(200, { ok: false, error: 'invalid_code' });
        if (form.get('redirect_uri') !== state.redirectUrl) return json(200, { ok: false, error: 'bad_redirect_uri' });
        return json(200, {
          ok: true, access_token: FAKE_SLACK.botToken, token_type: 'bot', scope: 'chat:write,incoming-webhook',
          bot_user_id: 'U0BOT', app_id: 'A0APP', team: { id: FAKE_SLACK.teamId, name: FAKE_SLACK.teamName },
          incoming_webhook: { channel: FAKE_SLACK.channelName, channel_id: FAKE_SLACK.channelId, url: webhookUrl, configuration_url: 'https://fake' },
        });
      }
      if (path === '/api/chat.postMessage') {
        if (token !== FAKE_SLACK.botToken) return json(200, { ok: false, error: 'invalid_auth' });
        switch (state.postMode) {
          case 'revoked': return json(200, { ok: false, error: 'token_revoked' });
          case 'not_in_channel': return json(200, { ok: false, error: 'not_in_channel' });
          case 'rate_limited': return json(429, { ok: false, error: 'ratelimited' }, { 'Retry-After': '1' });
          case 'server_error': return json(500, { ok: false, error: 'internal_error' });
        }
        state.messages.push({ via: 'chat.postMessage', token, channel: form.get('channel') ?? '', text: form.get('text') ?? '' });
        return json(200, { ok: true, channel: form.get('channel'), ts: '1.000' });
      }
      if (path === '/api/auth.revoke') {
        if (token) state.revoked.push(token);
        return json(200, { ok: true, revoked: true });
      }
      if (path === '/webhook/W0FAKE') {
        if (state.webhookMode === 'gone') { res.writeHead(404); return res.end('no_service'); }
        state.messages.push({ via: 'webhook', text: (JSON.parse(body || '{}') as { text?: string }).text ?? '' });
        res.writeHead(200); return res.end('ok');
      }
      json(404, { ok: false, error: 'unknown_method' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const webhookUrl = `${base}/webhook/W0FAKE`;
  return Object.assign(state, {
    apiUrl: `${base}/api/`,
    webhookUrl,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  });
}
