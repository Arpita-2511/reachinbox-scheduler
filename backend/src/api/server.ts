import { Client as ElasticClient } from '@elastic/elasticsearch';
import { loadConfigOrExit } from '../config/env.js';
import { createDatabase } from '../lib/database.js';
import { createLogger } from '../lib/logger.js';
import { createRedisConnection } from '../lib/redis.js';
import { handleShutdown } from '../lib/shutdown.js';
import { createEmailQueue, createQueueEnqueuer } from '../queue/email-queue.js';
import { createNotificationQueue } from '../queue/notification-queue.js';
import { createSlackMessenger } from '../integrations/slack.js';
import { createRedisSlackStateStore } from '../integrations/slack-oauth-state.js';
import { createEmailSearch } from '../search/email-search.js';
import { createApp } from './app.js';
import { createSessionStore } from './session.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

const config = loadConfigOrExit();
const logger = createLogger(config, 'api');
const db = createDatabase(config.databaseUrl);
const redis = createRedisConnection(config.redisUrl, 'producer', logger);
const emailQueue = createEmailQueue(redis);
emailQueue.on('error', (err) => logger.warn({ err }, 'Email queue error'));
// A handle on the worker's existing notifications queue (same name and Redis), for the dashboard only.
const notificationQueue = createNotificationQueue(redis);
notificationQueue.on('error', (err) => logger.warn({ err }, 'Notification queue error'));
const elastic = new ElasticClient({ node: config.elasticsearchUrl, requestTimeout: 2000, maxRetries: 0 });
const sessionStore = createSessionStore(db.pool, { pruneIntervalSeconds: 15 * 60 });

const app = createApp({
  config,
  logger,
  prisma: db.prisma,
  sessionStore,
  enqueuer: createQueueEnqueuer(emailQueue),
  slack: { states: createRedisSlackStateStore(redis), messenger: createSlackMessenger() },
  search: createEmailSearch({ es: elastic, alias: config.elasticsearchIndex, prisma: db.prisma }),
  dashboardQueues: [emailQueue, notificationQueue],
  health: {
    postgres: () => db.prisma.$queryRaw`SELECT 1`,
    redis: () => redis.ping(),
    elasticsearch: () => elastic.ping(),
  },
});

const server = app.listen(config.apiPort, () => {
  logger.info({ port: config.apiPort, env: config.nodeEnv, devLogin: config.devLoginEnabled }, 'API listening');
});

handleShutdown(
  logger,
  async () => {
    // Stop accepting connections; idle keep-alive sockets are closed so close() can complete.
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    await closed;
    await Promise.allSettled([sessionStore.close?.(), emailQueue.close(), notificationQueue.close(), elastic.close()]);
    await Promise.allSettled([redis.quit()]);
    await db.close();
  },
  SHUTDOWN_TIMEOUT_MS,
);
