import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { searchUnavailable, type EmailSearch } from '../../search/email-search.js';
import { pagination, statusFilter, userId } from './batches.js';

const searchQuery = z.object({
  q: z.string({ error: 'Enter a search term' }).trim().min(1, 'Enter a search term').max(200, 'At most 200 characters'),
  status: statusFilter,
  ...pagination,
});

/** GET /api/search/emails?q=…&status=…: full-text search over the signed-in user's emails only. */
export function searchRouter(search: EmailSearch | undefined, requireAuth: RequestHandler): Router {
  const router = Router();
  router.get('/search/emails', requireAuth, async (req, res) => {
    const { q, status, page, pageSize } = searchQuery.parse(req.query);
    if (!search) throw searchUnavailable();
    res.json(await search(userId(req), { query: q, statuses: status, page, pageSize }));
  });
  return router;
}
