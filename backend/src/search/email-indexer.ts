import type { Client } from '@elastic/elasticsearch';
import type { PrismaClient } from '../lib/database.js';
import type { Logger } from '../lib/logger.js';
import { createPeriodicTask } from '../lib/periodic.js';
import {
  SYNC_STATE_ID, aliasTargets, bulkIndexEmails, ensureEmailIndex, indexableInclude, isIndexMissing, isSearchUnavailable,
} from './email-index.js';

/**
 * Re-reads emails changed up to this long before the last synced time. It must exceed the longest
 * transaction that writes emails (batch creation: 30 s timeout), because a row's updated_at is set when
 * the statement runs, not when it commits, so a slow commit can make a row visible "in the past".
 */
export const SYNC_OVERLAP_MS = 35_000;

export interface EmailIndexerOptions {
  prisma: PrismaClient;
  es: Client;
  /** The search alias (ELASTICSEARCH_INDEX). */
  alias: string;
  logger: Logger;
  batchSize?: number;
}

export type SyncResult =
  | { ok: true; indexed: number; syncedUntil: number }
  | { ok: false; reason: string };

/**
 * Copies changed emails from PostgreSQL into Elasticsearch. Every status change already updates the
 * row's updated_at (Prisma @updatedAt), so the sync needs no hook in the send path: scheduling and
 * delivery never wait for, or fail because of, Elasticsearch. While Elasticsearch is down the synced
 * position does not move, so the index catches up by itself when it returns.
 */
export function createEmailIndexer({ prisma, es, alias, logger, batchSize = 500 }: EmailIndexerOptions) {
  let available = true;
  // Versions already written to `cacheFor`, so the overlap window is not re-sent on every run.
  const written = new Map<string, number>();
  let cacheFor: string | undefined;

  async function readState(): Promise<{ index: string; syncedUntil: number; fresh: boolean }> {
    let targets = await aliasTargets(es, alias);
    if (targets.length === 0) {
      // First run, or the index was lost: create it; its empty state makes this run a full sync.
      await ensureEmailIndex(es, alias, logger);
      targets = await aliasTargets(es, alias);
    }
    if (targets.length !== 1) throw new Error(`Search alias "${alias}" points to ${targets.length} indices; run "npm run search:reindex"`);
    const index = targets[0]!;
    const state = await es.get<{ syncedUntil?: number }>({ index, id: SYNC_STATE_ID }, { ignore: [404] });
    // No state document: a new, empty index (possibly recreated under the same name).
    return { index, syncedUntil: state.found ? (state._source?.syncedUntil ?? 0) : 0, fresh: !state.found };
  }

  async function syncChanges(): Promise<{ indexed: number; syncedUntil: number }> {
    const state = await readState();
    if (state.index !== cacheFor || state.fresh) {
      written.clear(); // a new or rebuilt index: everything must be written again
      cacheFor = state.index;
    }

    const from = new Date(Math.max(0, state.syncedUntil - SYNC_OVERLAP_MS));
    let cursor: { updatedAt: Date; id: string } | undefined;
    let syncedUntil = state.syncedUntil;
    let indexed = 0;
    for (;;) {
      const rows = await prisma.email.findMany({
        where: cursor
          ? { OR: [{ updatedAt: { gt: cursor.updatedAt } }, { updatedAt: cursor.updatedAt, id: { gt: cursor.id } }] }
          : { updatedAt: { gte: from } },
        include: indexableInclude,
        orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
        take: batchSize,
      });
      const changed = rows.filter((r) => written.get(r.id) !== r.updatedAt.getTime());
      await bulkIndexEmails(es, alias, changed);
      for (const r of changed) written.set(r.id, r.updatedAt.getTime());
      indexed += changed.length;
      const last = rows.at(-1);
      if (last) syncedUntil = Math.max(syncedUntil, last.updatedAt.getTime());
      if (rows.length < batchSize) break;
      cursor = { updatedAt: last!.updatedAt, id: last!.id };
    }

    for (const [id, version] of written) if (version < from.getTime()) written.delete(id);
    // Written to the concrete index: if a rebuild swapped the alias meanwhile, the new index keeps its own state.
    if (syncedUntil > state.syncedUntil) await es.index({ index: state.index, id: SYNC_STATE_ID, document: { syncedUntil } });
    return { indexed, syncedUntil };
  }

  /** One sync pass. Elasticsearch outages are reported, not thrown; other failures (bugs, mapping errors) throw. */
  async function syncOnce(): Promise<SyncResult> {
    try {
      const result = await syncChanges();
      if (!available) logger.info({ indexed: result.indexed }, 'Elasticsearch is reachable again; search index caught up');
      else if (result.indexed > 0) logger.debug({ indexed: result.indexed }, 'Search index updated');
      available = true;
      return { ok: true, ...result };
    } catch (err) {
      // index_missing: deleted mid-run; the next run recreates it and re-syncs everything.
      const missing = isIndexMissing(err);
      if (!missing && !isSearchUnavailable(err)) throw err;
      const reason = missing ? 'index_missing' : err instanceof Error ? err.name : 'unavailable';
      if (available) logger.warn({ reason }, 'Elasticsearch unavailable; search index will catch up when it returns');
      available = false;
      return { ok: false, reason };
    }
  }

  const task = createPeriodicTask('search-sync', async () => void (await syncOnce()), logger);
  return { syncOnce, start: task.start, stop: task.stop };
}
