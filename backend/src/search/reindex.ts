import type { Client } from '@elastic/elasticsearch';
import type { PrismaClient } from '../lib/database.js';
import type { Logger } from '../lib/logger.js';
import { EMAIL_INDEX_MAPPINGS, EMAIL_INDEX_SETTINGS, SYNC_STATE_ID, aliasTargets, bulkIndexEmails, indexableInclude } from './email-index.js';

export interface RebuildResult {
  index: string;
  documents: number;
  replaced: string[];
}

/**
 * Rebuilds the search index from PostgreSQL into a new concrete index, then points the alias at it in
 * one atomic step, so search keeps working on the old index during the rebuild. Changes made while it
 * runs are picked up by the worker's sync loop, which resumes from the rebuild's start time.
 */
export async function rebuildEmailIndex({ prisma, es, alias, logger, batchSize = 1000 }: {
  prisma: PrismaClient; es: Client; alias: string; logger: Logger; batchSize?: number;
}): Promise<RebuildResult> {
  const startedAt = Date.now();
  const index = `${alias}-v${startedAt}`;
  await es.indices.create({ index, settings: EMAIL_INDEX_SETTINGS, mappings: EMAIL_INDEX_MAPPINGS });
  let documents = 0;
  try {
    let cursor: string | undefined;
    for (;;) {
      const rows = await prisma.email.findMany({
        ...(cursor ? { where: { id: { gt: cursor } } } : {}),
        include: indexableInclude,
        orderBy: { id: 'asc' },
        take: batchSize,
      });
      await bulkIndexEmails(es, index, rows);
      documents += rows.length;
      if (rows.length < batchSize) break;
      cursor = rows.at(-1)!.id;
      logger.info({ documents }, 'Reindexing…');
    }
    await es.index({ index, id: SYNC_STATE_ID, document: { syncedUntil: startedAt } });
    await es.indices.refresh({ index });
  } catch (err) {
    // The half-built index is not in use yet: remove it, the old one keeps serving.
    await es.indices.delete({ index, ignore_unavailable: true }).catch(() => undefined);
    throw err;
  }

  const replaced = await aliasTargets(es, alias);
  // A plain index that has the alias's name (from before aliases were used) is removed in the same step.
  const legacy = replaced.length === 0 && (await es.indices.exists({ index: alias }));
  await es.indices.updateAliases({
    actions: [
      ...replaced.map((old) => ({ remove: { index: old, alias } })),
      ...(legacy ? [{ remove_index: { index: alias } }] : []),
      { add: { index, alias } },
    ],
  });
  // From here the new index is live; a failed cleanup only leaves an unused old index behind.
  for (const old of replaced) await es.indices.delete({ index: old, ignore_unavailable: true });
  return { index, documents, replaced: legacy ? [alias] : replaced };
}
