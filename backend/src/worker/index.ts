// Worker process: sends due emails, delivers Slack rate-limit alerts, keeps the search index in sync,
// and runs the recovery loops (outbox relay, reconciler).
// Runs separately from the API.  Usage (from backend/):  npm run dev:worker
import { Client as ElasticClient } from '@elastic/elasticsearch';
import { UnrecoverableError, Worker } from 'bullmq';
import { loadConfigOrExit } from '../config/env.js';
import { createSecretBox } from '../lib/crypto.js';
import { createDatabase } from '../lib/database.js';
import { createLogger } from '../lib/logger.js';
import { createRedisConnection } from '../lib/redis.js';
import { handleShutdown } from '../lib/shutdown.js';
import { createNodemailerMailer } from '../mail/mailer.js';
import { createEmailQueue, createQueueEnqueuer, EMAIL_SEND_QUEUE, type EmailJobData } from '../queue/email-queue.js';
import { createOutboxRelay } from '../queue/outbox-relay.js';
import { createSendSlotLimiter } from '../rate-limit/send-slot-limiter.js';
import { createReconciler } from '../queue/reconciler.js';
import { createNotificationEnqueuer, createNotificationQueue, NOTIFICATIONS_QUEUE, notificationJobDataSchema, type NotificationJobData } from '../queue/notification-queue.js';
import { createSenderLimitRecorder } from '../domain/rate-limit-events.js';
import { createNotificationProcessor } from './notification-processor.js';
import { createSlackMessenger } from '../integrations/slack.js';
import { createEmailIndexer } from '../search/email-indexer.js';
import { createEmailJobHandler } from './email-job-handler.js';
import { createEmailSendProcessor } from './email-send-processor.js';

const SHUTDOWN_TIMEOUT_MS = 60_000;

const config = loadConfigOrExit();
const logger = createLogger(config, 'worker');
const db = createDatabase(config.databaseUrl);
const workerConnection = createRedisConnection(config.redisUrl, 'worker', logger);
const producerConnection = createRedisConnection(config.redisUrl, 'producer', logger);
const emailQueue = createEmailQueue(producerConnection);
emailQueue.on('error', (err) => logger.warn({ err }, 'Email queue error'));
const enqueuer = createQueueEnqueuer(emailQueue);
const mailer = createNodemailerMailer();
const notificationConnection = createRedisConnection(config.redisUrl, 'worker', logger);
const notificationQueue = createNotificationQueue(producerConnection);
notificationQueue.on('error', (err) => logger.warn({ err }, 'Notification queue error'));
const notificationEnqueuer = createNotificationEnqueuer(notificationQueue);
// Fail-fast connection: if Redis is unreachable the limiter errors and nothing is sent unreserved.
const limiter = createSendSlotLimiter(producerConnection, {
  windowMs: config.rateLimits.windowMs,
  maxGlobalPerWindow: config.rateLimits.maxGlobalPerWindow,
});

const processEmail = createEmailSendProcessor({
  prisma: db.prisma,
  mailer,
  secretBox: createSecretBox(config.encryptionKey),
  logger,
  processingLeaseMs: config.processingLeaseMs,
  retry: { maxAttempts: config.sendMaxAttempts, baseDelayMs: config.sendBackoffMs },
  limiter,
  rateLimits: config.rateLimits,
  onSenderLimitReached: createSenderLimitRecorder(db.prisma, notificationEnqueuer, logger),
});

const worker = new Worker<EmailJobData>(EMAIL_SEND_QUEUE, createEmailJobHandler(processEmail), {
  connection: workerConnection,
  concurrency: config.workerConcurrency,
  // A job whose worker died is handed to another worker once; the processor then sees the expired
  // claim and marks the email UNKNOWN instead of sending it again.
  maxStalledCount: 1,
});
worker.on('failed', (job, err) => logger.warn({ jobId: job?.id, reason: err.message }, 'Email job failed'));
worker.on('error', (err) => logger.error({ err }, 'Worker error'));
worker.on('ready', () => logger.info({ queue: EMAIL_SEND_QUEUE, concurrency: config.workerConcurrency }, 'Worker ready'));

const processNotification = createNotificationProcessor({
  prisma: db.prisma,
  logger,
  secretBox: createSecretBox(config.encryptionKey),
  messenger: createSlackMessenger(),
  windowMs: config.rateLimits.windowMs,
});
const notificationWorker = new Worker<NotificationJobData>(
  NOTIFICATIONS_QUEUE,
  async (job) => {
    const data = notificationJobDataSchema.safeParse(job.data);
    if (!data.success) throw new UnrecoverableError('Invalid notification payload');
    // BullMQ retries temporary Slack failures; the last attempt records FAILED instead of throwing.
    const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    return processNotification(BigInt(data.data.eventId), { finalAttempt });
  },
  { connection: notificationConnection, concurrency: 1 },
);
notificationWorker.on('failed', (job, err) => logger.warn({ jobId: job?.id, reason: err.message }, 'Notification job failed'));
notificationWorker.on('error', (err) => logger.error({ err }, 'Notification worker error'));

// Search indexing runs beside delivery, never in its path: an Elasticsearch outage only delays search.
const elastic = new ElasticClient({ node: config.elasticsearchUrl, requestTimeout: 10_000, maxRetries: 0 });
const searchIndexer = createEmailIndexer({ prisma: db.prisma, es: elastic, alias: config.elasticsearchIndex, logger });

const relay = createOutboxRelay({ prisma: db.prisma, enqueuer, logger });
const reconciler = createReconciler({
  prisma: db.prisma, queue: emailQueue, enqueuer, logger, limiter,
  notifications: { queue: notificationQueue, enqueuer: notificationEnqueuer },
});
relay.start(config.outboxPollMs);
reconciler.start(config.reconcileIntervalMs); // first run immediately: repairs state left by a crash
searchIndexer.start(config.searchSyncIntervalMs);

handleShutdown(
  logger,
  async () => {
    await Promise.all([relay.stop(), reconciler.stop(), searchIndexer.stop()]);
    logger.info('Waiting for active jobs to finish');
    // Both let the job in progress finish; new jobs are not picked up.
    await Promise.all([worker.close(), notificationWorker.close()]);
    await Promise.all([emailQueue.close(), notificationQueue.close()]);
    mailer.close();
    await Promise.allSettled([workerConnection.quit(), notificationConnection.quit(), producerConnection.quit(), elastic.close()]);
    await db.close();
  },
  SHUTDOWN_TIMEOUT_MS,
);
