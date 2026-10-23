import { Client as ElasticClient } from '@elastic/elasticsearch';
import { Redis } from 'ioredis';
import { ConfigError, loadDotenvFile, parseEnv, type AppConfig } from '../config/env.js';
import { createDatabase } from '../lib/database.js';
import { createLogger } from '../lib/logger.js';
import { createApp } from './app.js';
import { createSessionStore } from './session.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

function loadConfig(): AppConfig {
  loadDotenvFile();
  try {
    return parseEnv(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
}

const config = loadConfig();
const logger = createLogger(config, 'api');
const db = createDatabase(config.databaseUrl);
const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 1 });
redis.on('error', (err) => logger.warn({ err }, 'Redis connection error'));
const elastic = new ElasticClient({ node: config.elasticsearchUrl, requestTimeout: 2000, maxRetries: 0 });
const sessionStore = createSessionStore(db.pool, { pruneIntervalSeconds: 15 * 60 });

const app = createApp({
  config,
  logger,
  prisma: db.prisma,
  sessionStore,
  health: {
    postgres: () => db.prisma.$queryRaw`SELECT 1`,
    redis: () => redis.ping(),
    elasticsearch: () => elastic.ping(),
  },
});

const server = app.listen(config.apiPort, () => {
  logger.info({ port: config.apiPort, env: config.nodeEnv, devLogin: config.devLoginEnabled }, 'API listening');
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Shutting down');
  setTimeout(() => {
    logger.error('Shutdown timed out; forcing exit');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS).unref();

  await new Promise<void>((resolve) => server.close(() => resolve()));
  await Promise.allSettled([sessionStore.close?.(), redis.quit(), elastic.close()]);
  await db.close();
  logger.info('Shutdown complete');
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
