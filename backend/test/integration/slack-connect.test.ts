// "Connect Slack" OAuth, status, disconnect and test message, against a local fake Slack,
// the real Redis state store (test DB 15) and the real PostgreSQL session store.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Redis } from 'ioredis';
import request from 'supertest';
import { createApp } from '../../src/api/app.js';
import { createSessionStore } from '../../src/api/session.js';
import { createSlackMessenger } from '../../src/integrations/slack.js';
import { createRedisSlackStateStore } from '../../src/integrations/slack-oauth-state.js';
import { createLogger } from '../../src/lib/logger.js';
import { FakeEnqueuer } from '../helpers/fakes.js';
import { FAKE_SLACK, startFakeSlack, type FakeSlack } from '../helpers/fake-slack.js';
import { createTestDatabase, createUserWithSender, integrationConfig, resetDatabase, signedInAgent, testRedisUrl, testSecretBox } from '../helpers/integration.js';

const REDIRECT = 'https://reachinbox-test.ngrok-free.dev/api/slack/callback';
const db = createTestDatabase();
const { prisma } = db;
const redis = new Redis(testRedisUrl(), { maxRetriesPerRequest: 1 });
const sessionStore = createSessionStore(db.pool, { pruneIntervalSeconds: false });
const config = integrationConfig({ SLACK_CLIENT_ID: FAKE_SLACK.clientId, SLACK_CLIENT_SECRET: FAKE_SLACK.clientSecret, SLACK_REDIRECT_URL: REDIRECT });
let slack: FakeSlack;
let app: ReturnType<typeof createApp>;
let alice: Awaited<ReturnType<typeof createUserWithSender>>;
let bob: Awaited<ReturnType<typeof createUserWithSender>>;

before(async () => {
  slack = await startFakeSlack(REDIRECT);
  const ok = async () => 'ok';
  app = createApp({
    config, logger: createLogger(config), prisma, sessionStore, enqueuer: new FakeEnqueuer(),
    health: { postgres: ok, redis: ok, elasticsearch: ok },
    slack: { states: createRedisSlackStateStore(redis), messenger: createSlackMessenger({ apiUrl: slack.apiUrl }), oauthOptions: { apiUrl: slack.apiUrl } },
  });
});
beforeEach(async () => {
  await resetDatabase(db);
  Object.assign(slack, { postMode: 'ok', webhookMode: 'ok', exchanges: [], messages: [], revoked: [] });
  alice = await createUserWithSender(db, 'alice');
  bob = await createUserWithSender(db, 'bob');
});
after(async () => {
  const keys = await redis.keys('reachinbox:slack-oauth-state:*');
  if (keys.length) await redis.del(...keys);
  redis.disconnect();
  await slack.close();
  await sessionStore.close?.();
  await db.close();
});

/** Starts the install as `agent` and returns the state Slack would send back. */
async function startInstall(agent: ReturnType<typeof request.agent>) {
  const res = await agent.get('/api/slack/install').expect(302);
  const url = new URL(res.headers.location as string);
  return { url, state: url.searchParams.get('state')! };
}
const settings = (outcome: string) => `${config.appOrigin}/settings?slack=${outcome}`;
/** Slack redirects to the public (ngrok) host: no session cookie arrives there. */
const callback = (query: string) => request(app).get(`/api/slack/callback?${query}`).expect(302);

describe('Connect Slack', () => {
  it('requires a signed-in user to start, and sends them to Slack with the right parameters', async () => {
    await request(app).get('/api/slack/install').expect(401);
    const { url, state } = await startInstall(await signedInAgent(app, alice.user.email));
    assert.equal(url.origin + url.pathname, 'https://slack.com/oauth/v2/authorize');
    assert.equal(url.searchParams.get('client_id'), FAKE_SLACK.clientId);
    assert.equal(url.searchParams.get('scope'), 'chat:write,incoming-webhook');
    assert.equal(url.searchParams.get('redirect_uri'), REDIRECT);
    assert.match(state, /^[A-Za-z0-9_-]{43}$/, '256-bit random state');
    const ttl = await redis.ttl(`reachinbox:slack-oauth-state:${state}`);
    assert.ok(ttl > 0 && ttl <= 600, `state expires within 10 minutes (ttl=${ttl})`);
  });

  it('completes on the callback host without a session, storing team, channel and encrypted secrets', async () => {
    const { state } = await startInstall(await signedInAgent(app, alice.user.email));
    const res = await callback(`code=${FAKE_SLACK.goodCode}&state=${state}`);
    assert.equal(res.headers.location, settings('connected'));
    assert.equal(slack.exchanges[0]?.get('redirect_uri'), REDIRECT);

    const row = await prisma.slackConnection.findUniqueOrThrow({ where: { userId: alice.user.id } });
    assert.deepEqual([row.teamId, row.teamName, row.channelId, row.channelName, row.scopes],
      [FAKE_SLACK.teamId, FAKE_SLACK.teamName, FAKE_SLACK.channelId, FAKE_SLACK.channelName, 'chat:write,incoming-webhook']);
    assert.ok(!Buffer.from(row.botTokenEnc).includes(Buffer.from(FAKE_SLACK.botToken)), 'bot token not stored in plain text');
    assert.equal(testSecretBox.decrypt(row.botTokenEnc), FAKE_SLACK.botToken);
    assert.ok(row.webhookUrlEnc && !Buffer.from(row.webhookUrlEnc).includes(Buffer.from('webhook')));
    assert.equal(testSecretBox.decrypt(row.webhookUrlEnc!), slack.webhookUrl);

    const status = await (await signedInAgent(app, alice.user.email)).get('/api/slack').expect(200);
    assert.deepEqual({ ...status.body.slack, connectedAt: undefined }, { connected: true, teamName: FAKE_SLACK.teamName, channelName: FAKE_SLACK.channelName, connectedAt: undefined });
    assert.ok(!JSON.stringify(status.body).includes('xoxb'), 'no token in the API response');
  });

  it('rejects a replayed, tampered, missing or unknown state, without calling Slack', async () => {
    const { state } = await startInstall(await signedInAgent(app, alice.user.email));
    assert.equal((await callback(`code=${FAKE_SLACK.goodCode}&state=${state}`)).headers.location, settings('connected'));
    assert.equal((await callback(`code=${FAKE_SLACK.goodCode}&state=${state}`)).headers.location, settings('error'), 'replay');
    assert.equal((await callback(`code=${FAKE_SLACK.goodCode}&state=${state.slice(0, -1)}A`)).headers.location, settings('error'), 'tampered');
    assert.equal((await callback(`code=${FAKE_SLACK.goodCode}`)).headers.location, settings('error'), 'missing');
    assert.equal((await callback(`code=${FAKE_SLACK.goodCode}&state=not-a-state`)).headers.location, settings('error'), 'malformed');
    assert.equal(slack.exchanges.length, 1, 'only the first, valid callback reached Slack');
  });

  it("refuses a state completed in a browser signed in as a different user (and burns it)", async () => {
    const { state } = await startInstall(await signedInAgent(app, alice.user.email));
    const bobAgent = await signedInAgent(app, bob.user.email);
    assert.equal((await bobAgent.get(`/api/slack/callback?code=${FAKE_SLACK.goodCode}&state=${state}`).expect(302)).headers.location, settings('error'));
    assert.equal(await prisma.slackConnection.count(), 0);
    assert.equal((await callback(`code=${FAKE_SLACK.goodCode}&state=${state}`)).headers.location, settings('error'), 'state was consumed');
  });

  it('handles the user cancelling at Slack and a failed code exchange', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    const cancelled = await startInstall(agent);
    assert.equal((await callback(`error=access_denied&state=${cancelled.state}`)).headers.location, settings('denied'));
    const bad = await startInstall(agent);
    assert.equal((await callback(`code=wrong-code&state=${bad.state}`)).headers.location, settings('error'));
    assert.equal(await prisma.slackConnection.count(), 0);
  });

  it('keeps one connection per user: reconnecting replaces it', async () => {
    const agent = await signedInAgent(app, alice.user.email);
    for (let i = 0; i < 2; i++) await callback(`code=${FAKE_SLACK.goodCode}&state=${(await startInstall(agent)).state}`);
    assert.equal(await prisma.slackConnection.count({ where: { userId: alice.user.id } }), 1);
  });
});

describe('isolation, disconnect and test message', () => {
  async function connect(email: string) {
    const agent = await signedInAgent(app, email);
    await callback(`code=${FAKE_SLACK.goodCode}&state=${(await startInstall(agent)).state}`);
    return agent;
  }

  it("each user sees and controls only their own connection", async () => {
    await connect(alice.user.email);
    const bobAgent = await signedInAgent(app, bob.user.email);
    assert.equal((await bobAgent.get('/api/slack').expect(200)).body.slack.connected, false);
    await bobAgent.delete('/api/slack').expect(204);
    await bobAgent.post('/api/slack/test').expect(409);
    assert.equal(await prisma.slackConnection.count({ where: { userId: alice.user.id } }), 1, "Alice's connection untouched");
    assert.equal(slack.revoked.length, 0);
    for (const [method, path] of [['get', '/api/slack'], ['delete', '/api/slack'], ['post', '/api/slack/test']] as const) {
      await request(app)[method](path).expect(401);
    }
  });

  it('disconnect revokes the token at Slack and deletes the connection', async () => {
    const agent = await connect(alice.user.email);
    await agent.delete('/api/slack').expect(204);
    assert.deepEqual(slack.revoked, [FAKE_SLACK.botToken]);
    assert.equal(await prisma.slackConnection.count(), 0);
    assert.equal((await agent.get('/api/slack').expect(200)).body.slack.connected, false);
    await agent.delete('/api/slack').expect(204);
  });

  it('sends a test message with chat.postMessage to the chosen channel', async () => {
    const agent = await connect(alice.user.email);
    const res = await agent.post('/api/slack/test').expect(200);
    assert.deepEqual(res.body, { sent: true, via: 'chat.postMessage' });
    assert.equal(slack.messages.length, 1);
    assert.deepEqual([slack.messages[0]!.channel, slack.messages[0]!.token], [FAKE_SLACK.channelId, FAKE_SLACK.botToken]);
    assert.match(slack.messages[0]!.text, /Slack notifications are connected/);
  });

  it('falls back to the install webhook when the bot cannot post to the channel', async () => {
    const agent = await connect(alice.user.email);
    slack.postMode = 'not_in_channel';
    assert.deepEqual((await agent.post('/api/slack/test').expect(200)).body, { sent: true, via: 'webhook' });
  });

  it('reports a revoked token and removes the dead connection; reports Slack being unavailable', async () => {
    const agent = await connect(alice.user.email);
    slack.postMode = 'rate_limited';
    assert.equal((await agent.post('/api/slack/test').expect(503)).body.error.code, 'SLACK_UNAVAILABLE');
    assert.equal(await prisma.slackConnection.count(), 1, 'a temporary failure keeps the connection');
    slack.postMode = 'revoked';
    assert.equal((await agent.post('/api/slack/test').expect(409)).body.error.code, 'SLACK_REVOKED');
    assert.equal(await prisma.slackConnection.count(), 0);
    assert.equal((await agent.post('/api/slack/test').expect(409)).body.error.code, 'SLACK_NOT_CONNECTED');
  });
});

describe('without Slack configured', () => {
  it('the Slack routes do not exist', async () => {
    const plainConfig = integrationConfig();
    const ok = async () => 'ok';
    const plain = createApp({ config: plainConfig, logger: createLogger(plainConfig), prisma, sessionStore, enqueuer: new FakeEnqueuer(), health: { postgres: ok, redis: ok, elasticsearch: ok } });
    const agent = await signedInAgent(plain, alice.user.email);
    for (const path of ['/api/slack', '/api/slack/install', '/api/slack/callback']) await agent.get(path).expect(404);
  });
});
