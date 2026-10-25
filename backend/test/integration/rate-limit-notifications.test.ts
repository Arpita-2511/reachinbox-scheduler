// Rate-limit events, the notification trigger and Slack delivery (SLACK-03/04/05), against a local fake Slack.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Redis } from 'ioredis';
import { createSenderLimitRecorder } from '../../src/domain/rate-limit-events.js';
import { createLogger } from '../../src/lib/logger.js';
import { createNotificationEnqueuer, createNotificationQueue, notificationJobId, type NotificationEnqueuer, type RateLimitEventRef } from '../../src/queue/notification-queue.js';
import { createReconciler, type QueueInspector } from '../../src/queue/reconciler.js';
import { createNotificationProcessor } from '../../src/worker/notification-processor.js';
import { createSlackMessenger } from '../../src/integrations/slack.js';
import { FakeEnqueuer } from '../helpers/fakes.js';
import { FAKE_SLACK, startFakeSlack, type FakeSlack } from '../helpers/fake-slack.js';
import { createTestDatabase, createUserWithSender, resetDatabase, testRedisUrl, testSecretBox } from '../helpers/integration.js';

const db = createTestDatabase();
const { prisma } = db;
const logger = createLogger({ logLevel: 'silent' });
const WINDOW = Date.parse('2026-10-24T10:00:00.000Z');

class FakeNotificationEnqueuer implements NotificationEnqueuer {
  queued: RateLimitEventRef[] = [];
  failWith: Error | null = null;
  async enqueue(event: RateLimitEventRef) {
    if (this.failWith) throw this.failWith;
    this.queued.push(event);
  }
}

/** Job states by job id; anything not listed is 'unknown' (missing). */
const inspector = (states: Record<string, string> = {}): QueueInspector => ({ getJobState: async (id) => states[id] ?? 'unknown' });
const emailInspector = inspector();

let notifications: FakeNotificationEnqueuer;
let senderId: string;
let userId: string;

beforeEach(async () => {
  await resetDatabase(db);
  notifications = new FakeNotificationEnqueuer();
  const { user, sender } = await createUserWithSender(db, 'alice');
  senderId = sender.id;
  userId = user.id;
});
after(async () => {
  await db.close();
});

const hit = (windowStartMs = WINDOW) => ({ senderId, windowStartMs, limit: 3, nextWindowStartMs: windowStartMs + 3_600_000 });

describe('recording a reached sender limit', () => {
  it('records one PENDING event and queues one notification, even when many workers report it at once', async () => {
    const recorders = Array.from({ length: 4 }, () => createSenderLimitRecorder(prisma, notifications, logger));
    await Promise.all(Array.from({ length: 12 }, (_, i) => recorders[i % 4]!(hit())));

    const rows = await prisma.rateLimitEvent.findMany();
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0]!.senderId, rows[0]!.windowStart.getTime(), rows[0]!.limitValue, rows[0]!.notificationStatus, rows[0]!.notificationError], [senderId, WINDOW, 3, 'PENDING', null]);
    assert.equal(rows[0]!.notifiedAt, null);
    assert.deepEqual(notifications.queued, [{ id: rows[0]!.id, senderId, windowStartMs: WINDOW }]);
  });

  it('records each window separately', async () => {
    const record = createSenderLimitRecorder(prisma, notifications, logger);
    await record(hit(WINDOW));
    await record(hit(WINDOW + 3_600_000));
    assert.equal(await prisma.rateLimitEvent.count(), 2);
    assert.equal(notifications.queued.length, 2);
  });

  it('does not queue again after a restart (a new recorder instance)', async () => {
    await createSenderLimitRecorder(prisma, notifications, logger)(hit());
    await createSenderLimitRecorder(prisma, notifications, logger)(hit());
    assert.equal(notifications.queued.length, 1);
  });

  it('keeps the event when queueing fails, without failing the email; the reconciler queues it once', async () => {
    notifications.failWith = new Error('Connection is closed');
    await createSenderLimitRecorder(prisma, notifications, logger)(hit()); // does not throw
    const [row] = await prisma.rateLimitEvent.findMany();
    assert.equal(row!.notificationStatus, 'PENDING');
    notifications.failWith = null;

    const reconcileWith = (states: Record<string, string>) =>
      createReconciler({ prisma, queue: emailInspector, enqueuer: new FakeEnqueuer(), logger, notifications: { queue: inspector(states), enqueuer: notifications } }).reconcile();
    const first = await reconcileWith({});
    assert.equal(first.notificationsRequeued, 1);
    assert.deepEqual(notifications.queued, [{ id: row!.id, senderId, windowStartMs: WINDOW }]);
    // Once its job exists (in any state) it is never queued again.
    const second = await reconcileWith({ [notificationJobId(senderId, WINDOW)]: 'completed' });
    assert.equal(second.notificationsRequeued, 0);
    assert.equal(notifications.queued.length, 1);
  });
});

describe('notification delivery to Slack (SLACK-03/04/05)', () => {
  const WINDOW_MS = 3_600_000;
  let slack: FakeSlack;
  before(async () => {
    slack = await startFakeSlack();
  });
  after(async () => {
    await slack.close();
  });
  beforeEach(() => {
    Object.assign(slack, { postMode: 'ok', webhookMode: 'ok', messages: [], revoked: [] });
  });

  const processor = () =>
    createNotificationProcessor({ prisma, logger, secretBox: testSecretBox, messenger: createSlackMessenger({ apiUrl: slack.apiUrl }), windowMs: WINDOW_MS });
  const connect = (withWebhook = true) =>
    prisma.slackConnection.create({
      data: {
        userId, teamId: FAKE_SLACK.teamId, teamName: FAKE_SLACK.teamName, channelId: FAKE_SLACK.channelId, channelName: FAKE_SLACK.channelName,
        botTokenEnc: testSecretBox.encrypt(FAKE_SLACK.botToken), webhookUrlEnc: withWebhook ? testSecretBox.encrypt(slack.webhookUrl) : null, scopes: 'chat:write,incoming-webhook',
      },
    });
  async function recordedEvent() {
    await createSenderLimitRecorder(prisma, notifications, logger)(hit());
    const [row] = await prisma.rateLimitEvent.findMany();
    return row!;
  }
  const stored = (id: bigint) => prisma.rateLimitEvent.findUniqueOrThrow({ where: { id } });

  it('skips with a recorded reason when the user has no Slack connection, and never retries it', async () => {
    const event = await recordedEvent();
    const process = processor();
    assert.equal(await process(event.id), 'skipped_not_connected');
    const row = await stored(event.id);
    assert.deepEqual([row.notificationStatus, row.notificationError, row.notifiedAt], ['SKIPPED', 'Slack not connected', null]);
    assert.equal(await process(event.id), 'already_handled');
    assert.equal(slack.messages.length, 0);

    const result = await createReconciler({ prisma, queue: emailInspector, enqueuer: new FakeEnqueuer(), logger, notifications: { queue: inspector(), enqueuer: notifications } }).reconcile();
    assert.equal(result.notificationsRequeued, 0, 'a SKIPPED event is not queued again');
  });

  it('sends one chat.postMessage naming the sender, window and next send time, then marks the event SENT', async () => {
    await connect();
    const event = await recordedEvent();
    assert.equal(await processor()(event.id), 'sent');
    assert.equal(slack.messages.length, 1);
    const [message] = slack.messages;
    assert.deepEqual([message!.via, message!.channel, message!.token], ['chat.postMessage', FAKE_SLACK.channelId, FAKE_SLACK.botToken]);
    assert.match(message!.text, /alice sender/);
    assert.match(message!.text, /alice\.sender@ethereal\.email/);
    assert.match(message!.text, /limit of 3 emails/);
    assert.ok(message!.text.includes(new Date(WINDOW).toISOString()), 'names the window');
    assert.ok(message!.text.includes(new Date(WINDOW + WINDOW_MS).toISOString()), 'names the next send window');
    const row = await stored(event.id);
    assert.equal(row.notificationStatus, 'SENT');
    assert.ok(row.notifiedAt);
    assert.equal(row.notificationError, null);
  });

  it('never sends twice for the same event: repeated or concurrent jobs find it handled', async () => {
    await connect();
    const event = await recordedEvent();
    const process = processor();
    assert.equal(await process(event.id), 'sent');
    assert.deepEqual(await Promise.all([process(event.id), process(event.id)]), ['already_handled', 'already_handled']);
    assert.equal(slack.messages.length, 1);
  });

  it('picks up a connection made after the worker started (no restart needed)', async () => {
    const process = processor(); // created while the user has no connection
    const first = await recordedEvent();
    assert.equal(await process(first.id), 'skipped_not_connected');
    await connect(); // the user connects Slack while the worker keeps running
    await createSenderLimitRecorder(prisma, notifications, logger)(hit(WINDOW + WINDOW_MS));
    const second = await prisma.rateLimitEvent.findFirstOrThrow({ where: { windowStart: new Date(WINDOW + WINDOW_MS) } });
    assert.equal(await process(second.id), 'sent');
    assert.equal(slack.messages.length, 1);
  });

  it('a revoked token: records FAILED, removes the dead connection, does not crash; later events are SKIPPED', async () => {
    await connect();
    slack.postMode = 'revoked';
    const event = await recordedEvent();
    assert.equal(await processor()(event.id), 'failed');
    const row = await stored(event.id);
    assert.equal(row.notificationStatus, 'FAILED');
    assert.match(row.notificationError ?? '', /revoked/);
    assert.equal(await prisma.slackConnection.count(), 0);

    await createSenderLimitRecorder(prisma, notifications, logger)(hit(WINDOW + WINDOW_MS));
    const later = await prisma.rateLimitEvent.findFirstOrThrow({ where: { windowStart: new Date(WINDOW + WINDOW_MS) } });
    assert.equal(await processor()(later.id), 'skipped_not_connected');
  });

  it('a temporary Slack failure is retried (event stays PENDING) and only the last attempt records FAILED', async () => {
    await connect();
    slack.postMode = 'server_error';
    const event = await recordedEvent();
    await assert.rejects(processor()(event.id), { name: 'SlackError' });
    assert.equal((await stored(event.id)).notificationStatus, 'PENDING', 'left for the BullMQ retry');
    assert.equal(await processor()(event.id, { finalAttempt: true }), 'failed');
    assert.equal((await stored(event.id)).notificationStatus, 'FAILED');
    assert.equal(await prisma.slackConnection.count(), 1, 'a temporary failure keeps the connection');
    assert.equal(slack.messages.length, 0);
  });

  it('uses the install webhook when the bot is not in the channel', async () => {
    await connect();
    slack.postMode = 'not_in_channel';
    const event = await recordedEvent();
    assert.equal(await processor()(event.id), 'sent');
    assert.deepEqual(slack.messages.map((m) => m.via), ['webhook']);
  });

  it('ignores unknown event ids', async () => {
    assert.equal(await processor()(999_999n), 'already_handled');
  });
});

describe('notification queue', () => {
  it('uses one deterministic job per sender and window', async () => {
    assert.equal(notificationJobId('sender-1', WINDOW), `ratelimit-sender-1-${WINDOW}`);
    assert.equal(notificationJobId('sender-1', WINDOW).includes(':'), false, 'BullMQ forbids ":" in job ids');
    const redis = new Redis(testRedisUrl(), { maxRetriesPerRequest: 1 });
    const queue = createNotificationQueue(redis);
    try {
      await queue.obliterate({ force: true });
      const enqueuer = createNotificationEnqueuer(queue);
      for (let i = 0; i < 3; i++) await enqueuer.enqueue({ id: 42n, senderId: 'sender-1', windowStartMs: WINDOW });
      const counts = await queue.getJobCounts('waiting', 'delayed', 'active', 'completed', 'failed', 'prioritized');
      assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), 1);
      const job = await queue.getJob(notificationJobId('sender-1', WINDOW));
      assert.deepEqual(job?.data, { eventId: '42' });
    } finally {
      await queue.obliterate({ force: true });
      await queue.close();
      redis.disconnect();
    }
  });
});
