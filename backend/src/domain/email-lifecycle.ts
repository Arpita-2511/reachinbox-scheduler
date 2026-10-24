import type { PrismaClient } from '../lib/database.js';

export const UNKNOWN_OUTCOME_REASON =
  'Delivery outcome unknown: the worker stopped while sending. Not retried automatically, to avoid a duplicate.';

/**
 * Marks emails whose worker claim expired while PROCESSING as UNKNOWN. An expired claim means the
 * worker died mid-send: the message may or may not have been delivered, so it is never resent
 * automatically (a user can retry it explicitly). Returns the ids that were marked.
 */
export interface ExpiredClaim {
  id: string;
  senderId: string;
  batchId: string;
}

export async function expireStaleClaims(prisma: PrismaClient, nowMs: number, emailIds?: string[]): Promise<ExpiredClaim[]> {
  const now = new Date(nowMs);
  const stale = await prisma.email.findMany({
    where: { status: 'PROCESSING', leaseUntil: { lt: now }, ...(emailIds ? { id: { in: emailIds } } : {}) },
    select: { id: true, attempts: true, senderId: true, batchId: true },
    take: 500,
  });

  const marked: ExpiredClaim[] = [];
  for (const { id, attempts, senderId, batchId } of stale) {
    const changed = await prisma.$transaction(async (tx) => {
      // Conditional on the same claim (attempt number) still being stale.
      const result = await tx.email.updateMany({
        where: { id, status: 'PROCESSING', attempts, leaseUntil: { lt: now } },
        data: { status: 'UNKNOWN', lastError: UNKNOWN_OUTCOME_REASON, leaseUntil: null },
      });
      if (result.count === 0) return false;
      await tx.emailEvent.create({
        data: { emailId: id, type: 'unknown', fromStatus: 'PROCESSING', toStatus: 'UNKNOWN', detail: { reason: 'claim expired', attempt: attempts } },
      });
      return true;
    });
    if (changed) marked.push({ id, senderId, batchId });
  }
  return marked;
}
