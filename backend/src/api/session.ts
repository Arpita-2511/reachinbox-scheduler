import connectPgSimple from 'connect-pg-simple';
import session, { type Store } from 'express-session';
import type pg from 'pg';
import type { RequestHandler } from 'express';
import type { AppConfig } from '../config/env.js';
import { SESSION_COOKIE_NAME, SESSION_MAX_AGE_MS } from '../config/constants.js';

export type SessionStore = Store & { close?: () => void | Promise<void> };

/** Sessions live in the Prisma-managed `sessions` table, so Redis only holds queue/limiter data. */
export function createSessionStore(pool: pg.Pool, options: { pruneIntervalSeconds: number | false }): SessionStore {
  const PgStore = connectPgSimple(session);
  return new PgStore({
    pool,
    tableName: 'sessions',
    createTableIfMissing: false, // the table is created by Prisma migrations
    pruneSessionInterval: options.pruneIntervalSeconds,
  });
}

export function sessionCookieOptions(config: Pick<AppConfig, 'isProduction'>) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: config.isProduction,
    path: '/',
  };
}

export function createSessionMiddleware(
  config: Pick<AppConfig, 'sessionSecret' | 'isProduction'>,
  store: Store,
): RequestHandler {
  return session({
    name: SESSION_COOKIE_NAME,
    secret: config.sessionSecret,
    store,
    resave: false,
    saveUninitialized: false,
    cookie: { ...sessionCookieOptions(config), maxAge: SESSION_MAX_AGE_MS },
  });
}
