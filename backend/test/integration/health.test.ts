// GET /api/health against the real Docker services (PostgreSQL test DB, Redis DB 15, Elasticsearch).
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { Client as ElasticClient } from '@elastic/elasticsearch';
import { Redis } from 'ioredis';
import session from 'express-session';
import request from 'supertest';
import { createApp } from '../../src/api/app.js';
import { createLogger } from '../../src/lib/logger.js';
import { FakeEnqueuer } from '../helpers/fakes.js';
import { createTestDatabase, integrationConfig } from '../helpers/integration.js';

const db = createTestDatabase();
const config = integrationConfig();
const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 1 });
const elastic = new ElasticClient({ node: config.elasticsearchUrl, requestTimeout: 2000, maxRetries: 0 });

after(async () => {
  redis.disconnect();
  await elastic.close();
  await db.close();
});

describe('GET /api/health (real services)', () => {
  it('reports every dependency up', async () => {
    const app = createApp({
      config,
      logger: createLogger(config),
      prisma: db.prisma,
      sessionStore: new session.MemoryStore(),
      health: {
        postgres: () => db.prisma.$queryRaw`SELECT 1`,
        redis: () => redis.ping(),
        elasticsearch: () => elastic.ping(),
      },
      enqueuer: new FakeEnqueuer(),
    });
    const res = await request(app).get('/api/health').expect(200);
    assert.deepEqual(
      { status: res.body.status, pg: res.body.checks.postgres.status, redis: res.body.checks.redis.status, es: res.body.checks.elasticsearch.status },
      { status: 'ok', pg: 'up', redis: 'up', es: 'up' },
    );
  });
});
