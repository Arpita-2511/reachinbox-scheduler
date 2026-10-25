// Elasticsearch index of emails, for search only. PostgreSQL stays the source of truth: the index is
// rebuilt from it (npm run search:reindex) and kept current by the worker's sync loop (email-indexer.ts).
//
// Layout: the configured name (ELASTICSEARCH_INDEX, default "emails") is an ALIAS for one concrete
// index "<alias>-v<n>", so a rebuild can be swapped in atomically. Each concrete index also holds one
// state document recording how far the sync has progressed; a lost or replaced index therefore always
// starts a full re-sync instead of silently staying empty.
import { errors, type Client, type estypes } from '@elastic/elasticsearch';
import type { EmailStatus } from '../generated/prisma/client.js';
import type { Logger } from '../lib/logger.js';

export const SYNC_STATE_ID = '_sync_state';

export interface EmailDocument {
  userId: string;
  batchId: string;
  senderId: string;
  toEmail: string;
  subject: string;
  body: string;
  status: EmailStatus;
  scheduledAt: string;
  nextAttemptAt: string | null;
  sentAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** An email row with the batch fields that are copied into the document. */
export interface IndexableEmail {
  id: string;
  userId: string;
  batchId: string;
  senderId: string;
  toEmail: string;
  status: EmailStatus;
  scheduledAt: Date;
  nextAttemptAt: Date | null;
  sentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  batch: { subject: string; body: string };
}

/** The Prisma `include` that loads what toEmailDocument needs. */
export const indexableInclude = { batch: { select: { subject: true, body: true } } } as const;

export function toEmailDocument(email: IndexableEmail): EmailDocument {
  return {
    userId: email.userId,
    batchId: email.batchId,
    senderId: email.senderId,
    toEmail: email.toEmail,
    subject: email.batch.subject,
    body: email.batch.body,
    status: email.status,
    scheduledAt: email.scheduledAt.toISOString(),
    nextAttemptAt: email.nextAttemptAt?.toISOString() ?? null,
    sentAt: email.sentAt?.toISOString() ?? null,
    createdAt: email.createdAt.toISOString(),
    updatedAt: email.updatedAt.toISOString(),
  };
}

export const EMAIL_INDEX_SETTINGS: estypes.IndicesIndexSettings = {
  number_of_shards: 1,
  number_of_replicas: 0, // single-node development cluster
  analysis: {
    // "john.smith@example.com" -> john, smith, example, com: any part of an address can be searched.
    tokenizer: { email_parts: { type: 'pattern', pattern: '[^\\p{L}\\p{N}]+' } },
    analyzer: { email_parts: { type: 'custom', tokenizer: 'email_parts', filter: ['lowercase'] } },
  },
};

export const EMAIL_INDEX_MAPPINGS: estypes.MappingTypeMapping = {
  dynamic: 'strict',
  properties: {
    userId: { type: 'keyword' },
    batchId: { type: 'keyword' },
    senderId: { type: 'keyword' },
    toEmail: { type: 'text', analyzer: 'email_parts', fields: { keyword: { type: 'keyword', ignore_above: 320 } } },
    subject: { type: 'text' },
    body: { type: 'text' },
    status: { type: 'keyword' },
    scheduledAt: { type: 'date' },
    nextAttemptAt: { type: 'date' },
    sentAt: { type: 'date' },
    createdAt: { type: 'date' },
    updatedAt: { type: 'date' },
    // Only on the sync state document (SYNC_STATE_ID).
    syncedUntil: { type: 'long' },
  },
};

/** Elasticsearch accepted the request but could not store the documents right now (overloaded, shard down). */
export class SearchUnavailableError extends Error {
  override name = 'SearchUnavailableError';
}

/** Elasticsearch cannot be reached or cannot serve the request right now (worth retrying later). */
export function isSearchUnavailable(err: unknown): boolean {
  if (err instanceof SearchUnavailableError) return true;
  if (err instanceof errors.ConnectionError || err instanceof errors.TimeoutError || err instanceof errors.NoLivingConnectionsError) return true;
  return err instanceof errors.ResponseError && (err.statusCode === 429 || (err.statusCode ?? 0) >= 500);
}

export function isIndexMissing(err: unknown): boolean {
  return err instanceof errors.ResponseError && err.statusCode === 404 && JSON.stringify(err.body ?? '').includes('index_not_found_exception');
}

/** The concrete indices behind the alias (empty when the alias does not exist). */
export async function aliasTargets(es: Client, alias: string): Promise<string[]> {
  try {
    return Object.keys(await es.indices.getAlias({ name: alias }));
  } catch (err) {
    if (err instanceof errors.ResponseError && err.statusCode === 404) return [];
    throw err;
  }
}

/** Creates the first concrete index and its alias when neither exists. Safe to call from several workers. */
export async function ensureEmailIndex(es: Client, alias: string, logger: Logger): Promise<void> {
  if ((await aliasTargets(es, alias)).length > 0) return;
  if (await es.indices.exists({ index: alias })) {
    throw new Error(`"${alias}" is a plain index, not an alias; run "npm run search:reindex" to migrate it`);
  }
  try {
    // A fixed first name: when two workers race, the loser gets "already exists" instead of a second index.
    await es.indices.create({ index: `${alias}-v1`, settings: EMAIL_INDEX_SETTINGS, mappings: EMAIL_INDEX_MAPPINGS, aliases: { [alias]: {} } });
    logger.info({ index: `${alias}-v1`, alias }, 'Search index created');
  } catch (err) {
    if (!(err instanceof errors.ResponseError && JSON.stringify(err.body ?? '').includes('resource_already_exists_exception'))) throw err;
  }
}

/**
 * Writes documents with their row's updated_at as an external version, so a stale or repeated write
 * can never replace a newer one (several workers, retries and rebuilds may index the same email).
 */
export async function bulkIndexEmails(es: Client, index: string, emails: IndexableEmail[]): Promise<void> {
  if (emails.length === 0) return;
  const operations = emails.flatMap((email) => [
    { index: { _index: index, _id: email.id, version: email.updatedAt.getTime(), version_type: 'external_gte' as const } },
    toEmailDocument(email),
  ]);
  const res = await es.bulk({ operations });
  if (!res.errors) return;
  // 409: Elasticsearch already holds a newer version of that email, which is the desired outcome.
  const failed = res.items.map((item) => item.index).filter((r) => r?.error && r.status !== 409);
  if (failed.length === 0) return;
  if (failed.every((r) => r!.status === 429 || r!.status >= 500)) {
    throw new SearchUnavailableError(`Elasticsearch rejected ${failed.length} document(s) with status ${failed[0]!.status}`);
  }
  throw new Error(`Search indexing rejected ${failed.length} document(s): ${failed[0]!.error?.type}: ${failed[0]!.error?.reason}`);
}

export interface SearchParams {
  userId: string;
  query: string;
  statuses?: EmailStatus[] | undefined;
  from: number;
  size: number;
}

/** Always restricted to one user: the userId filter is not optional. */
export function buildEmailSearch({ userId, query, statuses, from, size }: SearchParams): estypes.SearchRequest {
  return {
    from,
    size,
    track_total_hits: true,
    _source: false,
    query: {
      bool: {
        filter: [{ term: { userId } }, ...(statuses?.length ? [{ terms: { status: statuses } }] : [])],
        must: [
          {
            // bool_prefix: the last word may be incomplete, so results update while typing.
            multi_match: { query, type: 'bool_prefix', operator: 'and', fields: ['toEmail^3', 'subject^2', 'body'] },
          },
        ],
      },
    },
    sort: ['_score', { scheduledAt: 'desc' }],
  };
}
