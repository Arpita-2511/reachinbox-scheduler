import { Passport } from 'passport';
import { Strategy as GoogleStrategy, type Profile, type StrategyOptions, type VerifyCallback } from 'passport-google-oauth20';
import { toAuthUser } from '../api/middleware/require-auth.js';
import type { AppConfig, GoogleOAuthConfig } from '../config/env.js';
import { Prisma, type User } from '../generated/prisma/client.js';
import type { PrismaClient } from '../lib/database.js';
import type { Logger } from '../lib/logger.js';

export const GOOGLE_SCOPES = ['openid', 'email', 'profile'];

/** The parts of a Google account the app relies on. */
export interface GoogleIdentity {
  /** Google's stable subject id: the only reliable account key. */
  sub: string;
  email: string | null;
  /** True only when Google explicitly reports the email as verified. */
  emailVerified: boolean;
  name: string;
  avatarUrl: string | null;
}

/** Why a Google login was refused. Logged, never shown to the user in detail. */
export type GoogleLoginRefusal = 'missing_subject' | 'email_not_verified' | 'account_conflict';

export class GoogleLoginRejected extends Error {
  constructor(readonly reason: GoogleLoginRefusal) {
    super(`Google login rejected: ${reason}`);
    this.name = 'GoogleLoginRejected';
  }
}

type GoogleProfileInput = Pick<Profile, 'id' | 'displayName' | 'emails' | 'photos'> & { _json?: unknown };

export function mapGoogleProfile(profile: GoogleProfileInput): GoogleIdentity {
  const json = (profile._json ?? {}) as { sub?: unknown; email?: unknown; email_verified?: unknown; name?: unknown; picture?: unknown };
  const sub = typeof json.sub === 'string' && json.sub ? json.sub : profile.id;
  if (!sub) throw new GoogleLoginRejected('missing_subject');

  const rawEmail = typeof json.email === 'string' ? json.email : profile.emails?.[0]?.value;
  const email = rawEmail?.trim().toLowerCase() || null;
  // Only an explicit boolean `true` counts; anything else (missing, false, a string) is unverified.
  const emailVerified = (json.email_verified ?? profile.emails?.[0]?.verified) === true;

  const displayName = [profile.displayName, typeof json.name === 'string' ? json.name : undefined]
    .map((n) => n?.trim())
    .find((n) => n);
  const name = (displayName || email?.split('@')[0] || 'Google user').slice(0, 200);

  const picture = typeof json.picture === 'string' ? json.picture : profile.photos?.[0]?.value;
  const avatarUrl = picture && /^https:\/\//.test(picture) ? picture : null;

  return { sub, email, emailVerified, name, avatarUrl };
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

/**
 * Finds or creates the user for a Google identity:
 *  1. a user with this Google subject → that user (name and avatar refreshed);
 *  2. otherwise, only with a verified email: an existing account with that email and no Google
 *     subject is linked; an account linked to a different subject is refused; else a new user is created.
 * Unverified or missing emails are refused, so an unverified address can never claim an account.
 * Concurrent logins for the same identity resolve to one user (unique constraints + bounded retry).
 */
export async function resolveGoogleUser(prisma: PrismaClient, identity: GoogleIdentity, attempt = 0): Promise<User> {
  const profileData = { name: identity.name, avatarUrl: identity.avatarUrl };
  const bySub = await prisma.user.findUnique({ where: { googleSub: identity.sub } });
  if (bySub) return prisma.user.update({ where: { id: bySub.id }, data: profileData });

  if (!identity.email || !identity.emailVerified) throw new GoogleLoginRejected('email_not_verified');

  const byEmail = await prisma.user.findUnique({ where: { email: identity.email } });
  if (byEmail && byEmail.googleSub !== null) throw new GoogleLoginRejected('account_conflict');
  try {
    if (byEmail) {
      // Conditional: only links while the account is still unlinked.
      const linked = await prisma.user.updateMany({ where: { id: byEmail.id, googleSub: null }, data: { googleSub: identity.sub, ...profileData } });
      if (linked.count === 1) return prisma.user.findUniqueOrThrow({ where: { id: byEmail.id } });
    } else {
      return await prisma.user.create({ data: { googleSub: identity.sub, email: identity.email, ...profileData } });
    }
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }
  // Another login changed these rows at the same moment: resolve again from the start.
  if (attempt >= 2) throw new GoogleLoginRejected('account_conflict');
  return resolveGoogleUser(prisma, identity, attempt + 1);
}

/** Endpoint overrides, used only by tests to talk to a local fake Google. */
export interface GoogleEndpoints {
  authorizationURL: string;
  tokenURL: string;
  userProfileURL: string;
}

/**
 * A dedicated Passport instance with only the Google strategy. Passport sessions are not used:
 * after Google verifies the user, the app's own session is started (see routes/auth.ts).
 * The OAuth `state` and PKCE verifier are kept in the server-side session.
 * Google's access and refresh tokens are not needed and are never stored or logged.
 */
export function createGooglePassport(
  google: GoogleOAuthConfig,
  config: Pick<AppConfig, 'adminEmails'>,
  prisma: PrismaClient,
  logger: Logger,
  endpoints?: GoogleEndpoints,
) {
  const passport = new Passport();
  // `pkce` is supported by passport-oauth2 at runtime but missing from its type definitions.
  const options: StrategyOptions & { pkce: true } = {
    clientID: google.clientId,
    clientSecret: google.clientSecret,
    callbackURL: google.callbackUrl,
    scope: GOOGLE_SCOPES,
    state: true,
    pkce: true,
    ...(endpoints ?? {}),
  };
  passport.use(
    'google',
    new GoogleStrategy(
      options,
      (_accessToken: string, _refreshToken: string, profile: Profile, done: VerifyCallback) => {
        let identity: GoogleIdentity;
        try {
          identity = mapGoogleProfile(profile);
        } catch (err) {
          return err instanceof GoogleLoginRejected ? done(null, false, { refusal: err.reason }) : done(err);
        }
        resolveGoogleUser(prisma, identity).then(
          (user) => done(null, toAuthUser(user, config)),
          (err: unknown) => {
            if (err instanceof GoogleLoginRejected) {
              logger.warn({ reason: err.reason }, 'Google login refused');
              return done(null, false, { refusal: err.reason });
            }
            done(err);
          },
        );
      },
    ),
  );
  return passport;
}
