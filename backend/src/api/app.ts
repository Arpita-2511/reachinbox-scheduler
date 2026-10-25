import { randomUUID } from 'node:crypto';
import cors from 'cors';
import express, { type Express } from 'express';
import type { Store } from 'express-session';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import type { AppConfig } from '../config/env.js';
import { createBatchService } from '../domain/batch-service.js';
import type { PrismaClient } from '../lib/database.js';
import type { Logger } from '../lib/logger.js';
import type { EmailEnqueuer } from '../queue/email-queue.js';
import type { GoogleEndpoints } from '../auth/google.js';
import { createSecretBox } from '../lib/crypto.js';
import { createSlackOAuth, type SlackClientOptions, type SlackMessenger } from '../integrations/slack.js';
import type { SlackStateStore } from '../integrations/slack-oauth-state.js';
import { slackRouter } from './routes/slack.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { originCheck } from './middleware/origin-check.js';
import { requireAuth } from './middleware/require-auth.js';
import { authRouter } from './routes/auth.js';
import { schedulingRouter } from './routes/batches.js';
import { healthRouter, type HealthDependencies } from './routes/health.js';
import { searchRouter } from './routes/search.js';
import { queueDashboardRouter } from './routes/queue-dashboard.js';
import type { Queue } from 'bullmq';
import type { EmailSearch } from '../search/email-search.js';
import { createSessionMiddleware } from './session.js';

export interface AppDependencies {
  config: AppConfig;
  logger: Logger;
  prisma: PrismaClient;
  sessionStore: Store;
  health: HealthDependencies;
  /** Publishes BullMQ jobs for newly scheduled emails. */
  enqueuer: EmailEnqueuer;
  /** Test-only: a local fake Google for the OAuth flow. */
  googleEndpoints?: GoogleEndpoints;
  /** Required when Slack is configured: OAuth state storage and message delivery. */
  slack?: { states: SlackStateStore; messenger: SlackMessenger; oauthOptions?: SlackClientOptions };
  /** Email search (Elasticsearch). Without it the search endpoint answers 503. */
  search?: EmailSearch;
  /** The existing BullMQ queues shown on the admin dashboard. Without them the dashboard is not mounted. */
  dashboardQueues?: Queue[];
}

/**
 * Request logs record the path only: query strings can carry credentials such as the OAuth
 * authorization code on the Google callback.
 */
export const requestLogSerializers = {
  req: (req: Record<string, unknown>) => ({ ...req, url: typeof req.url === 'string' ? req.url.split('?')[0] : req.url, query: undefined }),
};

const REQUEST_ID_PATTERN = /^[\w-]{1,64}$/;

/** Builds the Express app without listening, so tests can drive it directly. */
export function createApp(deps: AppDependencies): Express {
  const { config, logger } = deps;
  const app = express();

  app.disable('x-powered-by');
  // The Vite dev proxy (and later the ngrok tunnel) forwards from loopback.
  app.set('trust proxy', 'loopback');

  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        const incoming = req.headers['x-request-id'];
        const id = typeof incoming === 'string' && REQUEST_ID_PATTERN.test(incoming) ? incoming : randomUUID();
        res.setHeader('X-Request-Id', id);
        return id;
      },
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
      serializers: requestLogSerializers,
    }),
  );
  app.use(helmet());
  app.use(cors({ origin: config.allowedOrigins, credentials: true }));
  app.use(express.json({ limit: '1mb' }));
  app.use(originCheck(config.allowedOrigins));

  // Health is registered before sessions so probes never touch the session table.
  app.use('/api', healthRouter(deps.health, logger));
  app.use('/api', createSessionMiddleware(config, deps.sessionStore));
  app.use('/api', authRouter(deps.prisma, config, { logger, ...(deps.googleEndpoints ? { googleEndpoints: deps.googleEndpoints } : {}) }));
  app.use(
    '/api',
    schedulingRouter(
      createBatchService({ prisma: deps.prisma, enqueuer: deps.enqueuer, logger, rateLimits: config.rateLimits }),
      deps.prisma,
      requireAuth(deps.prisma, config),
    ),
  );
  app.use('/api', searchRouter(deps.search, requireAuth(deps.prisma, config)));
  if (deps.dashboardQueues?.length) {
    app.use('/api', queueDashboardRouter({ queues: deps.dashboardQueues, requireAuth: requireAuth(deps.prisma, config), loginUrl: `${config.appOrigin}/login` }));
  }

  if (config.slack) {
    if (!deps.slack) throw new Error('Slack is configured but its dependencies were not provided');
    app.use(
      '/api',
      slackRouter({
        prisma: deps.prisma,
        config,
        logger,
        secretBox: createSecretBox(config.encryptionKey),
        oauth: createSlackOAuth(config.slack, deps.slack.oauthOptions),
        messenger: deps.slack.messenger,
        states: deps.slack.states,
        requireAuth: requireAuth(deps.prisma, config),
      }),
    );
  }

  app.use(notFoundHandler);
  app.use(errorHandler(logger));
  return app;
}
