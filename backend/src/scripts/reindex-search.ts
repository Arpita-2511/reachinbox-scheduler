// Rebuilds the Elasticsearch email index from PostgreSQL (the source of truth).
// Usage (from backend/):  npm run search:reindex
//
// Safe while the API and worker run: the new index is built beside the old one and swapped in
// atomically; the worker's sync loop then catches up on changes made during the rebuild.
// Reads the database only; nothing in PostgreSQL is changed.
import { Client as ElasticClient } from '@elastic/elasticsearch';
import { loadConfigOrExit } from '../config/env.js';
import { createDatabase } from '../lib/database.js';
import { createLogger } from '../lib/logger.js';
import { rebuildEmailIndex } from '../search/reindex.js';

async function main(): Promise<void> {
  const config = loadConfigOrExit();
  const logger = createLogger(config, 'reindex');
  const db = createDatabase(config.databaseUrl);
  const es = new ElasticClient({ node: config.elasticsearchUrl, requestTimeout: 60_000, maxRetries: 0 });
  try {
    const started = Date.now();
    const result = await rebuildEmailIndex({ prisma: db.prisma, es, alias: config.elasticsearchIndex, logger });
    console.log(`Search index rebuilt: ${result.documents} email(s) in ${result.index}, alias "${config.elasticsearchIndex}" now points to it (${Date.now() - started} ms).`);
    if (result.replaced.length) console.log(`Replaced: ${result.replaced.join(', ')}`);
  } finally {
    await es.close();
    await db.close();
  }
}

main().catch((err: unknown) => {
  console.error(`Reindex failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
