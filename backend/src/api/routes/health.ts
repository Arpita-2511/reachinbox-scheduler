import { Router } from 'express';
import type { Logger } from '../../lib/logger.js';

export interface HealthDependencies {
  postgres: () => Promise<unknown>;
  redis: () => Promise<unknown>;
  elasticsearch: () => Promise<unknown>;
}

type ProbeResult = { status: 'up' | 'down'; latencyMs: number };

const PROBE_TIMEOUT_MS = 2000;

async function probe(name: string, check: () => Promise<unknown>, logger: Logger): Promise<ProbeResult> {
  const started = performance.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${PROBE_TIMEOUT_MS} ms`)), PROBE_TIMEOUT_MS);
    });
    const result = await Promise.race([check(), timeout]);
    if (result === false) throw new Error('check returned false');
    return { status: 'up', latencyMs: Math.round(performance.now() - started) };
  } catch (err) {
    // Details go to the log only: the endpoint is public and must not leak hostnames or errors.
    logger.warn({ err, dependency: name }, 'Health check failed');
    return { status: 'down', latencyMs: Math.round(performance.now() - started) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET /health. PostgreSQL and Redis are required (503 when either is down).
 * Elasticsearch only powers search, so its outage reports "degraded" with 200.
 */
export function healthRouter(deps: HealthDependencies, logger: Logger): Router {
  const router = Router();
  router.get('/health', async (_req, res) => {
    const [postgres, redis, elasticsearch] = await Promise.all([
      probe('postgres', deps.postgres, logger),
      probe('redis', deps.redis, logger),
      probe('elasticsearch', deps.elasticsearch, logger),
    ]);
    const coreUp = postgres.status === 'up' && redis.status === 'up';
    const status = !coreUp ? 'down' : elasticsearch.status === 'up' ? 'ok' : 'degraded';
    res.status(coreUp ? 200 : 503).json({ status, checks: { postgres, redis, elasticsearch } });
  });
  return router;
}
