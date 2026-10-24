import { Queue, type JobsOptions } from 'bullmq';
import type { Redis } from 'ioredis';
import { z } from 'zod';

export const NOTIFICATIONS_QUEUE = 'notifications';

/** BigInt ids travel as strings: job data is JSON. */
export const notificationJobDataSchema = z.object({ eventId: z.string().regex(/^\d+$/) });
export type NotificationJobData = z.infer<typeof notificationJobDataSchema>;

/** One job per sender per window, so a repeated trigger can never queue a second notification. */
export const notificationJobId = (senderId: string, windowStartMs: number) => `ratelimit-${senderId}-${windowStartMs}`;

const NOTIFICATION_JOB_DEFAULTS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 2000 },
  removeOnComplete: { age: 7 * 24 * 3600, count: 10_000 },
  removeOnFail: { age: 30 * 24 * 3600 },
};

export interface RateLimitEventRef {
  id: bigint;
  senderId: string;
  windowStartMs: number;
}

export interface NotificationEnqueuer {
  enqueue(event: RateLimitEventRef): Promise<void>;
}

export function createNotificationQueue(connection: Redis): Queue<NotificationJobData> {
  return new Queue<NotificationJobData>(NOTIFICATIONS_QUEUE, { connection, defaultJobOptions: NOTIFICATION_JOB_DEFAULTS });
}

export function createNotificationEnqueuer(queue: Pick<Queue<NotificationJobData>, 'add'>): NotificationEnqueuer {
  return {
    async enqueue(event) {
      await queue.add('rate-limit', { eventId: event.id.toString() }, { jobId: notificationJobId(event.senderId, event.windowStartMs) });
    },
  };
}
