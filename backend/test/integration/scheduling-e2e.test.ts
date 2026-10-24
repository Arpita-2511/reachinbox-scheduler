// End-to-end: API -> PostgreSQL -> BullMQ delayed job in real Redis (test DB 15) -> Worker -> fake mailer.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Worker, type Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { createLogger } from '../../src/lib/logger.js';
import { createEmailQueue, createQueueEnqueuer, EMAIL_SEND_QUEUE, emailJobId, type EmailJobData } from '../../src/queue/email-queue.js';
import { createEmailJobHandler } from '../../src/worker/email-job-handler.js';
import { createEmailSendProcessor } from '../../src/worker/email-send-processor.js';
import { createSendSlotLimiter } from '../../src/rate-limit/send-slot-limiter.js';
import { FakeMailer } from '../helpers/fakes.js';
import {
  createTestApp,
  createTestDatabase,
  createUserWithSender,
  resetDatabase,
  signedInAgent,
  testRedisUrl,
  testSecretBox,
  waitFor,
} from '../helpers/integration.js';

const db = createTestDatabase();
const logger = createLogger({ logLevel: 'silent' });
const producer = new Redis(testRedisUrl(), { maxRetriesPerRequest: 1 });
const workerConnection = new Redis(testRedisUrl(), { maxRetriesPerRequest: null });
const mailer = new FakeMailer();
let queue: Queue<EmailJobData>;
let worker: Worker<EmailJobData>;

before(async () => {
  await resetDatabase(db);
  queue = createEmailQueue(producer);
  await queue.obliterate({ force: true }); // test Redis DB only
  const processEmail = createEmailSendProcessor({
    prisma: db.prisma, mailer, secretBox: testSecretBox, logger, processingLeaseMs: 60_000, retry: { maxAttempts: 3, baseDelayMs: 100 },
    limiter: createSendSlotLimiter(producer, { windowMs: 3_600_000, maxGlobalPerWindow: 0, keyPrefix: `test:rl:e2e:${Date.now()}:` }),
    rateLimits: { minDelayBetweenEmailsMs: 100, maxPerSenderPerWindow: 10_000, maxGlobalPerWindow: 0, windowMs: 3_600_000 },
  });
  worker = new Worker<EmailJobData>(EMAIL_SEND_QUEUE, createEmailJobHandler(processEmail), { connection: workerConnection, concurrency: 1 });
  await worker.waitUntilReady();
});

after(async () => {
  await worker.close();
  await queue.obliterate({ force: true });
  await queue.close();
  producer.disconnect();
  workerConnection.disconnect();
  await db.close();
});

describe('scheduling end to end', () => {
  it('holds the email as a delayed job until its scheduled time, then sends it once', async () => {
    const { user } = await createUserWithSender(db, 'e2e');
    const app = createTestApp(db, createQueueEnqueuer(queue));
    const agent = await signedInAgent(app, user.email);

    const scheduledAt = new Date(Date.now() + 2000);
    const { batch } = (
      await agent.post('/api/batches').send({ recipients: ['lead@example.com'], subject: 'E2E', body: 'Hello', scheduledAt: scheduledAt.toISOString() }).expect(201)
    ).body;
    const emailId: string = batch.emails[0].id;

    assert.equal(await queue.getJobState(emailJobId(emailId)), 'delayed');
    assert.equal(mailer.sent.length, 0, 'nothing is sent before the scheduled time');

    const sent = await waitFor(async () => {
      const email = await db.prisma.email.findUniqueOrThrow({ where: { id: emailId } });
      return email.status === 'SENT' ? email : null;
    }, 15_000);

    assert.ok(sent.sentAt!.getTime() >= scheduledAt.getTime() - 50, 'not sent early');
    assert.ok(sent.sentAt!.getTime() <= scheduledAt.getTime() + 5000, 'sent within 5 s of the scheduled time');
    assert.equal(mailer.sent.length, 1);
    await waitFor(async () => (await queue.getJobState(emailJobId(emailId))) === 'completed', 5000);

    const view = await agent.get(`/api/emails/${emailId}`).expect(200);
    assert.equal(view.body.email.status, 'SENT');
    assert.deepEqual(view.body.email.events.map((e: { type: string }) => e.type), ['scheduled', 'processing', 'sent']);
  });
});
