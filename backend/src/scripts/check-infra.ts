// Phase 1 infrastructure check: verifies PostgreSQL, Redis and Elasticsearch are
// reachable with the settings from the root .env file and configured as expected.
// Usage (from backend/):  npm run check:infra
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import pg from 'pg';
import { Redis } from 'ioredis';
import { Client as ElasticClient } from '@elastic/elasticsearch';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
dotenv.config({ path: path.join(rootDir, '.env'), quiet: true });

type CheckResult = { name: string; ok: boolean; detail: string };

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set in ${path.join(rootDir, '.env')}`);
  return value;
}

function describeError(err: unknown): string {
  if (err instanceof AggregateError) return err.errors.map(describeError).join('; ');
  return err instanceof Error ? err.message || err.name : String(err);
}

async function checkPostgres(url: string, label: string): Promise<CheckResult> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const { rows } = await client.query<{ version: string; db: string; port: number }>(
      "select current_setting('server_version') as version, current_database() as db, inet_server_port() as port",
    );
    const row = rows[0];
    if (!row) return { name: label, ok: false, detail: 'query returned no rows' };
    // A major version other than 17 means we reached the wrong server (e.g. the local 5432 service).
    const ok = row.version.startsWith('17.');
    return {
      name: label,
      ok,
      detail: `database=${row.db} server_version=${row.version}${ok ? '' : ' (expected 17.x: wrong server?)'}`,
    };
  } catch (err) {
    return { name: label, ok: false, detail: describeError(err) };
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function checkRedis(url: string): Promise<CheckResult> {
  const redis = new Redis(url, {
    lazyConnect: true,
    connectTimeout: 5000,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null, // one-shot check: fail fast instead of reconnecting
  });
  // ioredis reports the underlying socket error here; connect() itself only says "Connection is closed".
  let socketError: unknown;
  redis.on('error', (err) => {
    socketError = err;
  });
  try {
    await redis.connect();
    const pong = await redis.ping();
    const [, policy] = (await redis.config('GET', 'maxmemory-policy')) as string[];
    const [, aof] = (await redis.config('GET', 'appendonly')) as string[];
    const version = /redis_version:(\S+)/.exec(await redis.info('server'))?.[1] ?? 'unknown';
    const problems: string[] = [];
    if (policy !== 'noeviction') problems.push(`maxmemory-policy=${policy} (BullMQ requires noeviction)`);
    if (aof !== 'yes') problems.push(`appendonly=${aof} (jobs would not survive restarts)`);
    return {
      name: 'Redis',
      ok: pong === 'PONG' && problems.length === 0,
      detail: `ping=${pong} version=${version} maxmemory-policy=${policy} appendonly=${aof}` +
        (problems.length ? ` | PROBLEMS: ${problems.join(', ')}` : ''),
    };
  } catch (err) {
    return { name: 'Redis', ok: false, detail: describeError(socketError ?? err) };
  } finally {
    redis.disconnect();
  }
}

async function checkElasticsearch(url: string): Promise<CheckResult> {
  const es = new ElasticClient({ node: url, requestTimeout: 5000, maxRetries: 0 });
  try {
    const info = await es.info();
    const health = await es.cluster.health();
    const ok = health.status === 'green' || health.status === 'yellow';
    return {
      name: 'Elasticsearch',
      ok,
      detail: `version=${info.version.number} cluster_status=${health.status}`,
    };
  } catch (err) {
    return { name: 'Elasticsearch', ok: false, detail: describeError(err) };
  } finally {
    await es.close().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const results = await Promise.all([
    checkPostgres(requireEnv('DATABASE_URL'), 'PostgreSQL (dev)'),
    checkPostgres(requireEnv('TEST_DATABASE_URL'), 'PostgreSQL (test)'),
    checkRedis(requireEnv('REDIS_URL')),
    checkElasticsearch(requireEnv('ELASTICSEARCH_URL')),
  ]);

  for (const r of results) {
    console.log(`${r.ok ? '[OK]  ' : '[FAIL]'} ${r.name.padEnd(18)} ${r.detail}`);
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed === 0 ? '\nAll infrastructure checks passed.' : `\n${failed} check(s) failed.`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((err: unknown) => {
  console.error(`[FAIL] ${describeError(err)}`);
  process.exitCode = 1;
});
