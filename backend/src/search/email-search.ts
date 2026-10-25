import type { Client } from '@elastic/elasticsearch';
import { emailWithSubject, toEmailDto, type EmailDto, type Page } from '../domain/batch-service.js';
import type { EmailStatus } from '../generated/prisma/client.js';
import type { PrismaClient } from '../lib/database.js';
import { AppError } from '../lib/errors.js';
import { buildEmailSearch, isIndexMissing, isSearchUnavailable } from './email-index.js';

/** Elasticsearch serves at most 10 000 hits per query without scrolling. */
const MAX_WINDOW = 10_000;

export interface EmailSearchInput {
  query: string;
  statuses?: EmailStatus[] | undefined;
  page: number;
  pageSize: number;
}

export type EmailSearch = (userId: string, input: EmailSearchInput) => Promise<Page<EmailDto>>;

export const searchUnavailable = () =>
  new AppError(503, 'SEARCH_UNAVAILABLE', 'Search is temporarily unavailable. Scheduling and sending are not affected.');

/**
 * Elasticsearch finds the matching ids; the rows themselves come from PostgreSQL (again restricted to
 * the user), so results always show the current status even if the index is a moment behind.
 */
export function createEmailSearch({ es, alias, prisma }: { es: Client; alias: string; prisma: PrismaClient }): EmailSearch {
  return async (userId, { query, statuses, page, pageSize }) => {
    const from = (page - 1) * pageSize;
    if (from + pageSize > MAX_WINDOW) throw new AppError(400, 'VALIDATION_ERROR', `Search results are limited to the first ${MAX_WINDOW}; refine the search`);

    let hits;
    try {
      const res = await es.search({ index: alias, ...buildEmailSearch({ userId, query, statuses, from, size: pageSize }) });
      hits = res.hits;
    } catch (err) {
      if (isSearchUnavailable(err) || isIndexMissing(err)) throw searchUnavailable();
      throw err;
    }

    const ids = hits.hits.map((h) => h._id!);
    const rows = ids.length
      ? await prisma.email.findMany({ where: { id: { in: ids }, userId, ...(statuses?.length ? { status: { in: statuses } } : {}) }, include: emailWithSubject })
      : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const total = typeof hits.total === 'number' ? hits.total : (hits.total?.value ?? 0);
    return { items: ids.flatMap((id) => (byId.has(id) ? [toEmailDto(byId.get(id)!)] : [])), page, pageSize, total };
  };
}
