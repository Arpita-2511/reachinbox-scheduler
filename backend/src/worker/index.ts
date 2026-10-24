// Worker process: sends due emails, publishes outbox rows and reconciles Redis with PostgreSQL.
// Runs separately from the API.  Usage (from backend/):  npm run dev:worker
import { Worker } from 'bullmq';
import { loadConfigOrExit } from '../config/env.js';
import { createSecretBox } from '../lib/crypto.js';
import { createDatabase } from '../lib/database.js';
import { createLogger } from '../lib/logger.js';
import { createRedisConnection } from '../lib/redis.js';
import { handleShutdown } from '../lib/shutdown.js';
import { createNodemailerMailer } from '../mail/mailer.js';
import { createEmailQueue, createQueueEnqueuer, EMAIL_SEND_QUEUE, type EmailJobData } from '../queue/email-queue.js';
import { createOutboxRelay } from '../queue/outbox-relay.js';
import { createReconciler } from '../queue/reconciler.js';
import { createEmailJobHandler } from './email-job-handler.js';
import { createEmailSendProcessor } from './email-send-processor.js';

const SHUTDOWN_TIMEOUT_MS = 60_000;
// Configurable concurrency arrives with rate limiting in Phase 5.
const CONCURRENCY = 1;

const config = loadConfigOrExit();
const logger = createLogger(config, 'worker');
const db = createDatabase(config.databaseUrl);
const workerConnection = createRedisConnection(config.redisUrl, 'worker', logger);
const producerConnection = createRedisConnection(config.redisUrl, 'producer', logger);
const emailQueue = createEmailQueue(producerConnection);
emailQueue.on('error', (err) => logger.warn({ err }, 'Email queue error'));
const enqueuer = createQueueEnqueuer(emailQueue);
const mailer = createNodemailerMailer();

const processEmail = createEmailSendProcessor({
  prisma: db.prisma,
  mailer,
  secretBox: createSecretBox(config.encryptionKey),
  logger,
  processingLeaseMs: config.processingLeaseMs,
  retry: { maxAttempts: config.sendMaxAttempts, baseDelayMs: config.sendBackoffMs },
});

const worker = new Worker<EmailJobData>(EMAIL_SEND_QUEUE, createEmailJobHandler(processEmail), {
  connection: workerConnection,
  concurrency: CONCURRENCY,
  // A job whose worker died is handed to another worker once; the processor then sees the expired
  // claim and marks the email UNKNOWN instead of sending it again.
  maxStalledCount: 1,
});
worker.on('failed', (job, err) => logger.warn({ jobId: job?.id, reason: err.message }, 'Email job failed'));
worker.on('error', (err) => logger.error({ err }, 'Worker error'));
worker.on('ready', () => logger.info({ queue: EMAIL_SEND_QUEUE, concurrency: CONCURRENCY }, 'Worker ready'));

const relay = createOutboxRelay({ prisma: db.prisma, enqueuer, logger });
const reconciler = createReconciler({ prisma: db.prisma, queue: emailQueue, enqueuer, logger });
relay.start(config.outboxPollMs);
reconciler.start(config.reconcileIntervalMs); // first run immediately: repairs state left by a crash

handleShutdown(
  logger,
  async () => {
    await Promise.all([relay.stop(), reconciler.stop()]);
    logger.info('Waiting for active jobs to finish');
    await worker.close(); // lets the job in progress finish; new jobs are not picked up
    await emailQueue.close();
    mailer.close();
    await Promise.allSettled([workerConnection.quit(), producerConnection.quit()]);
    await db.close();
  },
  SHUTDOWN_TIMEOUT_MS,
);
