import { createBullBoard } from '@bull-board/api';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { ExpressAdapter } from '@bull-board/express';
import type { Queue } from 'bullmq';
import { Router, type RequestHandler } from 'express';
import { AppError } from '../../lib/errors.js';

/** Under /api so the frontend's dev proxy (and its session cookie) reach it too. */
export const QUEUE_DASHBOARD_PATH = '/api/admin/queues';

const DESCRIPTIONS: Record<string, string> = {
  'email-send': 'One delayed job per scheduled email; the delay is the send time.',
  notifications: 'Slack alerts when a sender reaches its hourly limit.',
};

const READ_METHODS = new Set(['GET', 'HEAD']);

/** The dashboard only observes: any other method is refused before Bull Board sees it. */
const readOnly: RequestHandler = (req, _res, next) => {
  if (!READ_METHODS.has(req.method)) return next(new AppError(405, 'READ_ONLY', 'The queue dashboard is read-only'));
  next();
};

const adminOnly: RequestHandler = (req, _res, next) => {
  if (!req.user?.isAdmin) return next(new AppError(403, 'FORBIDDEN', 'The queue dashboard is limited to administrators'));
  next();
};

/** A signed-out browser is sent to the login page; API clients get the usual 401. */
function loginRedirect(loginUrl: string): RequestHandler {
  return (req, res, next) => {
    if (!req.session.userId && req.method === 'GET' && req.accepts(['json', 'html']) === 'html') return res.redirect(loginUrl);
    next();
  };
}

/**
 * Bull Board (live view of BullMQ queues) for signed-in users listed in ADMIN_EMAILS, read-only:
 * no retry, promote, remove, clean, pause or empty. It shows the queues the worker already uses;
 * observing them never adds, moves or changes jobs, so scheduling behaviour is unaffected.
 */
export function queueDashboardRouter({ queues, requireAuth, loginUrl }: { queues: Queue[]; requireAuth: RequestHandler; loginUrl: string }): Router {
  const serverAdapter = new ExpressAdapter();
  serverAdapter.setBasePath(QUEUE_DASHBOARD_PATH);
  createBullBoard({
    queues: queues.map((queue) => new BullMQAdapter(queue, { readOnlyMode: true, allowRetries: false, description: DESCRIPTIONS[queue.name] ?? '' })),
    serverAdapter,
    // An empty logo path hides Bull Board's default logo next to the title.
    options: { uiConfig: { boardTitle: 'ReachInbox queues', boardLogo: { path: '' } } },
  });

  const router = Router();
  router.use('/admin/queues', readOnly, loginRedirect(loginUrl), requireAuth, adminOnly, serverAdapter.getRouter() as RequestHandler);
  return router;
}
