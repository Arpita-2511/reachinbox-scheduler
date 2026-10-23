import { Router, type Request } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../../config/env.js';
import { DEV_USER, SESSION_COOKIE_NAME } from '../../config/constants.js';
import type { PrismaClient } from '../../lib/database.js';
import { notFound } from '../../lib/errors.js';
import { requireAuth, toAuthUser } from '../middleware/require-auth.js';
import { sessionCookieOptions } from '../session.js';

const devLoginBody = z.object({
  email: z.email().trim().toLowerCase().default(DEV_USER.email),
});

function regenerateSession(req: Request): Promise<void> {
  return new Promise((resolve, reject) => req.session.regenerate((err) => (err ? reject(err) : resolve())));
}

function saveSession(req: Request): Promise<void> {
  return new Promise((resolve, reject) => req.session.save((err) => (err ? reject(err) : resolve())));
}

function destroySession(req: Request): Promise<void> {
  return new Promise((resolve, reject) => req.session.destroy((err) => (err ? reject(err) : resolve())));
}

/** Establishes a fresh session for `userId`. A new session id prevents session fixation. */
export async function startUserSession(req: Request, userId: string): Promise<void> {
  await regenerateSession(req);
  req.session.userId = userId;
  await saveSession(req);
}

export function authRouter(prisma: PrismaClient, config: AppConfig): Router {
  const router = Router();

  router.get('/me', requireAuth(prisma, config), (req, res) => {
    res.json({ user: req.user });
  });

  router.post('/auth/logout', async (req, res) => {
    await destroySession(req);
    res.clearCookie(SESSION_COOKIE_NAME, sessionCookieOptions(config));
    res.status(204).end();
  });

  // Development-only login as a seeded user, replaced by Google OAuth in Phase 6.
  // The route does not exist at all unless explicitly enabled outside production.
  if (config.devLoginEnabled) {
    router.post('/auth/dev-login', async (req, res) => {
      const { email } = devLoginBody.parse(req.body ?? {});
      const user = await prisma.user.findUnique({ where: { email } });
      if (!user) throw notFound('User');
      await startUserSession(req, user.id);
      res.json({ user: toAuthUser(user, config) });
    });
  }

  return router;
}
