// Rate-limit events and the notification trigger (SLACK-03 / SLACK-04 scope for Phase 5).
import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { Redis } from 'ioredis';
import { createSenderLimitRecorder } from '../../src/domain/rate-limit-events.js';
import { createLogger } from '../../src/lib/logger.js';
import { createNotificationEnqueuer, createNotificationQueue, notificationJobId, type NotificationEnqueuer, type RateLimitEventRef } from '../../src/queue/notification-queue.js';
import { createReconciler, type QueueInspector } from '../../src/queue/reconciler.js';
import { createNotificationProcessor } from '../../src/worker/notification-processor.js';
import { FakeEnqueuer } from '../helpers/fakes.js';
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

describe('notification processing (actual Slack delivery is Phase 6)', () => {
  it('skips with a recorded reason when the user has no Slack connection, and never retries it', async () => {
    await createSenderLimitRecorder(prisma, notifications, logger)(hit());
    const [row] = await prisma.rateLimitEvent.findMany();
    const process = createNotificationProcessor({ prisma, logger });
    assert.equal(await process(row!.id), 'skipped_not_connected');
    const stored = await prisma.rateLimitEvent.findUniqueOrThrow({ where: { id: row!.id } });
    assert.deepEqual([stored.notificationStatus, stored.notificationError, stored.notifiedAt], ['SKIPPED', 'Slack not connected', null]);
    assert.equal(await process(row!.id), 'already_handled');

    const result = await createReconciler({ prisma, queue: emailInspector, enqueuer: new FakeEnqueuer(), logger, notifications: { queue: inspector(), enqueuer: notifications } }).reconcile();
    assert.equal(result.notificationsRequeued, 0, 'a SKIPPED event is not queued again');
  });

  it('never marks an event SENT without a delivered message: with a connection it stays PENDING', async () => {
    await prisma.slackConnection.create({ data: { userId, teamId: 'T1', teamName: 'Team', botTokenEnc: testSecretBox.encrypt('xoxb-test'), scopes: 'chat:write' } });
    await createSenderLimitRecorder(prisma, notifications, logger)(hit());
    const [row] = await prisma.rateLimitEvent.findMany();
    assert.equal(await createNotificationProcessor({ prisma, logger })(row!.id), 'pending_delivery');
    const stored = await prisma.rateLimitEvent.findUniqueOrThrow({ where: { id: row!.id } });
    assert.equal(stored.notificationStatus, 'PENDING');
    assert.equal(stored.notifiedAt, null);
  });

  it('ignores unknown event ids', async () => {
    assert.equal(await createNotificationProcessor({ prisma, logger })(999_999n), 'already_handled');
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
