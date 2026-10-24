import { Redis } from 'ioredis';
import type { Logger } from './logger.js';

/**
 * - `producer`: API/relay connection that adds jobs and answers health checks. Fails fast when Redis
 *   is down, so a request is never stuck (the outbox relay publishes the job later).
 * - `worker`: BullMQ Worker connection. BullMQ requires `maxRetriesPerRequest: null` for its
 *   blocking commands, so it waits for Redis to come back instead of failing.
 */
export function createRedisConnection(url: string, role: 'producer' | 'worker', logger: Logger): Redis {
  const redis = new Redis(url, { maxRetriesPerRequest: role === 'worker' ? null : 1 });
  redis.on('error', (err) => logger.warn({ err, role }, 'Redis connection error'));
  return redis;
}
