import { Queue, type JobsOptions } from 'bullmq';
import type { Redis } from 'ioredis';
import { z } from 'zod';

export const EMAIL_SEND_QUEUE = 'email-send';

export const emailJobDataSchema = z.object({ emailId: z.uuid() });
export type EmailJobData = z.infer<typeof emailJobDataSchema>;

/**
 * One job per email, with an id derived from the email id. Adding the same job twice is a no-op,
 * so the API fast path, the outbox relay and the reconciler can all publish without duplicates.
 * (BullMQ forbids ":" in custom job ids.)
 */
export const emailJobId = (emailId: string) => `email-${emailId}`;

export const EMAIL_JOB_DEFAULTS: JobsOptions = {
  // Retries are decided by the processor (PostgreSQL is the source of truth for attempts),
  // which re-delays the same job; BullMQ itself never re-runs a failed job.
  attempts: 1,
  removeOnComplete: { age: 7 * 24 * 3600, count: 10_000 },
  removeOnFail: { age: 30 * 24 * 3600 },
};

export interface EmailToEnqueue {
  emailId: string;
  /** When the email should be sent; times in the past mean "as soon as possible". */
  sendAt: Date;
}

export interface EnqueueOptions {
  /**
   * Replace a finished (completed/failed) job with the same id, e.g. when a failed email is retried.
   * Brand-new emails cannot have one, so the API skips the lookup for them.
   */
  replaceFinished?: boolean;
}

export interface EmailEnqueuer {
  enqueue(emails: readonly EmailToEnqueue[], options?: EnqueueOptions): Promise<void>;
  /** Removes jobs that have not started yet (best effort; the worker skips cancelled emails anyway). */
  discard(emailIds: readonly string[]): Promise<void>;
}

interface JobHandle {
  getState(): Promise<string>;
  remove(): Promise<void>;
}

/** The parts of BullMQ's Queue used here, so tests can substitute a fake. */
export interface EmailQueueLike {
  addBulk(jobs: { name: string; data: EmailJobData; opts?: JobsOptions }[]): Promise<unknown>;
  getJob(jobId: string): Promise<JobHandle | undefined>;
}

export function createEmailQueue(connection: Redis): Queue<EmailJobData> {
  return new Queue<EmailJobData>(EMAIL_SEND_QUEUE, { connection, defaultJobOptions: EMAIL_JOB_DEFAULTS });
}

const CHUNK = 500;
const FINISHED_STATES = new Set(['completed', 'failed']);
const NOT_STARTED_STATES = new Set(['delayed', 'waiting', 'prioritized']);

/** Publishes BullMQ delayed jobs: delay = time until `sendAt`, never negative. */
export function createQueueEnqueuer(queue: EmailQueueLike, now: () => number = Date.now): EmailEnqueuer {
  async function removeJobsIn(emailIds: readonly string[], states: Set<string>): Promise<void> {
    await Promise.all(
      emailIds.map(async (emailId) => {
        const job = await queue.getJob(emailJobId(emailId));
        if (job && states.has(await job.getState())) await job.remove();
      }),
    );
  }

  return {
    async enqueue(emails, { replaceFinished = true } = {}) {
      for (let i = 0; i < emails.length; i += CHUNK) {
        const chunk = emails.slice(i, i + CHUNK);
        if (replaceFinished) await removeJobsIn(chunk.map((e) => e.emailId), FINISHED_STATES);
        const current = now();
        await queue.addBulk(
          chunk.map(({ emailId, sendAt }) => ({
            name: 'send',
            data: { emailId },
            opts: { jobId: emailJobId(emailId), delay: Math.max(0, sendAt.getTime() - current) },
          })),
        );
      }
    },

    async discard(emailIds) {
      for (let i = 0; i < emailIds.length; i += CHUNK) {
        await removeJobsIn(emailIds.slice(i, i + CHUNK), NOT_STARTED_STATES);
      }
    },
  };
}
