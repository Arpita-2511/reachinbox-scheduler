import { notFound } from './errors.js';

/**
 * Returns the record if it belongs to `userId`; otherwise throws 404 (not 403),
 * so users cannot discover whether another user's record exists.
 */
export function assertOwned<T extends { userId: string }>(
  record: T | null | undefined,
  userId: string,
  what = 'Resource',
): T {
  if (!record || record.userId !== userId) throw notFound(what);
  return record;
}
