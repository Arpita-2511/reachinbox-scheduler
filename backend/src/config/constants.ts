/** Seeded user for development and tests (db:seed, dev login). Never used in production. */
export const DEV_USER = {
  email: 'dev@reachinbox.local',
  name: 'Dev User',
} as const;

export const SESSION_COOKIE_NAME = 'ri.sid';
export const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
