import { z } from 'zod';
import { emailAddress } from './email-address.js';

export const MAX_RECIPIENTS_PER_BATCH = 5000;
/** A scheduled time up to this far in the past is treated as "send now" (client clock skew). */
export const PAST_TOLERANCE_MS = 60_000;
export const MAX_SCHEDULE_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;

const idempotencyKey = z
  .string()
  .regex(/^[\w.:-]{1,255}$/, 'must be 1-255 characters: letters, digits, "_", "-", ".", ":"');

/** Validates the body of POST /api/batches. `now` is injectable for deterministic tests. */
export function createBatchRequestSchema(now: () => number = Date.now) {
  return z
    .object({
      senderId: z.uuid({ error: 'Invalid sender id' }).optional(),
      recipients: z
        .array(emailAddress)
        .min(1, 'At least one recipient is required')
        .max(MAX_RECIPIENTS_PER_BATCH, `At most ${MAX_RECIPIENTS_PER_BATCH} recipients per batch`),
      subject: z
        .string()
        .trim()
        .min(1, 'Subject is required')
        .max(998, 'Subject is too long')
        .refine((s) => !/[\r\n]/.test(s), 'Subject must be a single line'),
      body: z.string().trim().min(1, 'Body is required').max(100_000, 'Body is too long'),
      scheduledAt: z.iso
        .datetime({ offset: true, error: 'Must be an ISO 8601 date-time with a timezone, e.g. 2026-10-24T10:00:00Z' })
        .transform((value) => new Date(value)),
      /** Gap between consecutive emails of this batch. Never below the sender-wide minimum. */
      delayBetweenMs: z.number({ error: 'Must be a number of milliseconds' }).int('Must be a whole number of milliseconds').min(0, 'Must not be negative').max(3_600_000, 'Must be at most 1 hour (3600000 ms)').optional(),
      /** Sends per rate-limit window for this batch. Checked against the sender's limit by the service. */
      hourlyLimit: z.number({ error: 'Must be a number' }).int('Must be a whole number').min(1, 'Must be at least 1').max(100_000, 'Must be at most 100000').optional(),
    })
    .superRefine((input, ctx) => {
      // zod still runs this when a field failed validation, so values may be unparsed here.
      if (Array.isArray(input.recipients)) {
        const first = new Map<string, number>();
        input.recipients.forEach((address, index) => {
          const seen = first.get(address);
          if (seen === undefined) first.set(address, index);
          else ctx.addIssue({ code: 'custom', path: ['recipients', index], message: `Duplicate recipient (same as position ${seen})` });
        });
      }

      if (!(input.scheduledAt instanceof Date)) return;
      const delta = input.scheduledAt.getTime() - now();
      if (delta < -PAST_TOLERANCE_MS) {
        ctx.addIssue({ code: 'custom', path: ['scheduledAt'], message: 'Must not be in the past' });
      } else if (delta > MAX_SCHEDULE_AHEAD_MS) {
        ctx.addIssue({ code: 'custom', path: ['scheduledAt'], message: 'Must be within one year' });
      }
    });
}

export type CreateBatchRequest = z.infer<ReturnType<typeof createBatchRequestSchema>>;

export function parseIdempotencyKey(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const parsed = idempotencyKey.safeParse(header);
  if (!parsed.success) {
    throw new z.ZodError([{ code: 'custom', path: ['Idempotency-Key'], message: parsed.error.issues[0]?.message ?? 'Invalid', input: header }]);
  }
  return parsed.data;
}
