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
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { originCheck } from './middleware/origin-check.js';
import { requireAuth } from './middleware/require-auth.js';
import { authRouter } from './routes/auth.js';
import { schedulingRouter } from './routes/batches.js';
import { healthRouter, type HealthDependencies } from './routes/health.js';
import { createSessionMiddleware } from './session.js';

export interface AppDependencies {
  config: AppConfig;
  logger: Logger;
  prisma: PrismaClient;
  sessionStore: Store;
  health: HealthDependencies;
  /** Publishes BullMQ jobs for newly scheduled emails. */
  enqueuer: EmailEnqueuer;
}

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
    }),
  );
  app.use(helmet());
  app.use(cors({ origin: config.allowedOrigins, credentials: true }));
  app.use(express.json({ limit: '1mb' }));
  app.use(originCheck(config.allowedOrigins));

  // Health is registered before sessions so probes never touch the session table.
  app.use('/api', healthRouter(deps.health, logger));
  app.use('/api', createSessionMiddleware(config, deps.sessionStore));
  app.use('/api', authRouter(deps.prisma, config));
  app.use(
    '/api',
    schedulingRouter(
      createBatchService({ prisma: deps.prisma, enqueuer: deps.enqueuer, logger, rateLimits: config.rateLimits }),
      deps.prisma,
      requireAuth(deps.prisma, config),
    ),
  );

  app.use(notFoundHandler);
  app.use(errorHandler(logger));
  return app;
}
