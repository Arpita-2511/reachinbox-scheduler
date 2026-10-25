import { Router, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../../config/env.js';
import { DEV_USER, SESSION_COOKIE_NAME } from '../../config/constants.js';
import type { PrismaClient } from '../../lib/database.js';
import { notFound } from '../../lib/errors.js';
import { createGooglePassport, GOOGLE_SCOPES, type GoogleEndpoints } from '../../auth/google.js';
import type { Logger } from '../../lib/logger.js';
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

export interface AuthRouterOptions {
  logger: Logger;
  /** Test-only: point the Google strategy at a local fake Google. */
  googleEndpoints?: GoogleEndpoints;
}

export function authRouter(prisma: PrismaClient, config: AppConfig, { logger, googleEndpoints }: AuthRouterOptions): Router {
  const router = Router();

  router.get('/me', requireAuth(prisma, config), (req, res) => {
    res.json({ user: req.user });
  });

  router.post('/auth/logout', async (req, res) => {
    await destroySession(req);
    res.clearCookie(SESSION_COOKIE_NAME, sessionCookieOptions(config));
    res.status(204).end();
  });

  // Google OAuth login. Registered only when Google is configured.
  if (config.google) {
    const passport = createGooglePassport(config.google, config, prisma, logger, googleEndpoints);
    // Generic outcome only: the reason is logged, never shown, so nothing reveals which emails exist.
    const loginFailed = (code: 'access_denied' | 'login_failed') => `${config.appOrigin}/login?error=${code}`;

    // Redirects to Google; the OAuth state and PKCE verifier are kept in the server-side session.
    router.get('/auth/google', passport.authenticate('google', { session: false, scope: GOOGLE_SCOPES }) as RequestHandler);

    router.get('/auth/google/callback', (req, res, next) => {
      const handle = (err: unknown, user: Express.User | false | undefined, info?: { refusal?: string }) => {
        if (err) {
          const details = err as { name?: string; oauthError?: { statusCode?: number } };
          logger.warn({ reason: 'oauth_error', errorName: details.name, statusCode: details.oauthError?.statusCode }, 'Google login failed');
          return res.redirect(loginFailed('login_failed'));
        }
        if (!user) {
          const denied = req.query.error === 'access_denied';
          logger.warn({ reason: info?.refusal ?? (denied ? 'access_denied' : 'invalid_callback') }, 'Google login failed');
          return res.redirect(loginFailed(denied ? 'access_denied' : 'login_failed'));
        }
        // A fresh session id for the signed-in user (session fixation defence).
        startUserSession(req, user.id).then(() => res.redirect(`${config.appOrigin}/`), next);
      };
      (passport.authenticate('google', { session: false }, handle) as RequestHandler)(req, res, next);
    });
  }

  // Development-only login as a seeded user. Never available in production (see config/env.ts).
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
