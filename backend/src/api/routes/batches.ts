import { Router, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import { createBatchRequestSchema, parseIdempotencyKey } from '../../domain/batch-request.js';
import { EMAIL_STATUSES, type BatchService } from '../../domain/batch-service.js';
import { listSenders } from '../../domain/senders.js';
import type { PrismaClient } from '../../lib/database.js';
import { notFound, unauthenticated } from '../../lib/errors.js';

export const pagination = {
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
};
/** `?status=SENT,FAILED` (case-insensitive). */
export const statusFilter = z
  .string()
  .optional()
  .transform((value) => value?.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean))
  .pipe(z.array(z.enum(EMAIL_STATUSES)).optional());
const listBatchesQuery = z.object(pagination);
const listEmailsQuery = z.object({
  ...pagination,
  status: statusFilter,
  order: z.enum(['asc', 'desc']).default('desc'),
});

export function userId(req: Request): string {
  if (!req.user) throw unauthenticated();
  return req.user.id;
}

/** Malformed ids are answered like unknown ones: 404, without hinting at the expected format. */
function idParam(req: Request, what: string): string {
  const parsed = z.uuid().safeParse(req.params.id);
  if (!parsed.success) throw notFound(what);
  return parsed.data;
}

export function schedulingRouter(service: BatchService, prisma: PrismaClient, requireAuth: RequestHandler): Router {
  const router = Router();
  const createBatchBody = createBatchRequestSchema();

  router.post('/batches', requireAuth, async (req, res) => {
    const idempotencyKey = parseIdempotencyKey(req.get('Idempotency-Key'));
    const input = createBatchBody.parse(req.body ?? {});
    const { batch, created } = await service.createBatch(userId(req), input, idempotencyKey);
    res.status(created ? 201 : 200).location(`/api/batches/${batch.id}`).json({ batch });
  });

  router.get('/batches', requireAuth, async (req, res) => {
    res.json(await service.listBatches(userId(req), listBatchesQuery.parse(req.query)));
  });

  router.get('/batches/:id', requireAuth, async (req, res) => {
    res.json({ batch: await service.getBatch(userId(req), idParam(req, 'Batch')) });
  });

  router.get('/emails', requireAuth, async (req, res) => {
    const { status, ...rest } = listEmailsQuery.parse(req.query);
    res.json(await service.listEmails(userId(req), { ...rest, ...(status ? { statuses: status } : {}) }));
  });

  router.get('/emails/:id', requireAuth, async (req, res) => {
    res.json({ email: await service.getEmail(userId(req), idParam(req, 'Email')) });
  });

  router.post('/emails/:id/cancel', requireAuth, async (req, res) => {
    res.json({ email: await service.cancelEmail(userId(req), idParam(req, 'Email')) });
  });

  router.post('/emails/:id/retry', requireAuth, async (req, res) => {
    res.json({ email: await service.retryEmail(userId(req), idParam(req, 'Email')) });
  });

  router.get('/senders', requireAuth, async (req, res) => {
    res.json({ items: await listSenders(prisma, userId(req)) });
  });

  return router;
}
