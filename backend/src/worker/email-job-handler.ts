import { DelayedError, UnrecoverableError, type Job } from 'bullmq';
import { emailJobDataSchema, type EmailJobData } from '../queue/email-queue.js';
import type { ProcessOutcome } from './email-send-processor.js';

/**
 * Adapts the processor to BullMQ:
 * - `retry` / `wait`: the same job is moved back to the delayed set (no BullMQ attempt is used);
 * - `failed` / `unknown`: the job fails without BullMQ retries (the reason is visible in the queue);
 * - `sent` / `skipped`: the job completes.
 */
export function createEmailJobHandler(processEmail: (emailId: string) => Promise<ProcessOutcome>) {
  return async (job: Job<EmailJobData>, token?: string): Promise<'sent' | 'skipped'> => {
    const data = emailJobDataSchema.safeParse(job.data);
    if (!data.success) throw new UnrecoverableError('Invalid job payload');

    const outcome = await processEmail(data.data.emailId);
    switch (outcome.kind) {
      case 'retry':
      case 'wait':
        await job.moveToDelayed(outcome.at.getTime(), token);
        throw new DelayedError();
      case 'failed':
      case 'unknown':
        throw new UnrecoverableError(outcome.reason);
      default:
        return outcome.kind;
    }
  };
}
