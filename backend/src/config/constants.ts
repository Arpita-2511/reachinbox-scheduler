/** Seeded user for development before Google OAuth exists (Phase 6). Never used in production. */
export const DEV_USER = {
  email: 'dev@reachinbox.local',
  name: 'Dev User',
} as const;

export const SESSION_COOKIE_NAME = 'ri.sid';
export const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
