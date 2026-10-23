import type { RequestHandler } from 'express';
import type { AppConfig } from '../../config/env.js';
import type { PrismaClient } from '../../lib/database.js';
import { unauthenticated } from '../../lib/errors.js';
import type { AuthUser } from '../../types/express.js';

export function toAuthUser(
  user: { id: string; email: string; name: string; avatarUrl: string | null },
  config: Pick<AppConfig, 'adminEmails'>,
): AuthUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    isAdmin: config.adminEmails.has(user.email.toLowerCase()),
  };
}

/** Loads the session's user into `req.user`, or responds 401. */
export function requireAuth(
  prisma: PrismaClient,
  config: Pick<AppConfig, 'adminEmails'>,
): RequestHandler {
  return async (req, _res, next) => {
    const userId = req.session.userId;
    if (!userId) throw unauthenticated();

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw unauthenticated(); // user deleted after the session was created

    req.user = toAuthUser(user, config);
    next();
  };
}
