import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { JobsOptions } from 'bullmq';
import { createQueueEnqueuer, emailJobId, type EmailJobData } from '../../src/queue/email-queue.js';

type AddedJob = { name: string; data: EmailJobData; opts?: JobsOptions };

/** Fake queue: records added jobs; `existing` holds jobs that already exist, with their state. */
function recordingQueue(existing: Record<string, string> = {}) {
  const calls: AddedJob[][] = [];
  const removed: string[] = [];
  return {
    calls,
    removed,
    addBulk: async (jobs: AddedJob[]) => void calls.push(jobs),
    getJob: async (jobId: string) =>
      jobId in existing
        ? { getState: async () => existing[jobId]!, remove: async () => void removed.push(jobId) }
        : undefined,
  };
}

const NOW = Date.parse('2026-10-24T10:00:00.000Z');
const id = (n: number) => `0199a000-0000-7000-8000-${String(n).padStart(12, '0')}`;

describe('createQueueEnqueuer', () => {
  it('adds one delayed job per email with a stable job id', async () => {
    const queue = recordingQueue();
    await createQueueEnqueuer(queue, () => NOW).enqueue([
      { emailId: id(1), sendAt: new Date(NOW + 90_000) },
      { emailId: id(2), sendAt: new Date(NOW + 1_500) },
    ]);
    assert.deepEqual(queue.calls, [
      [
        { name: 'send', data: { emailId: id(1) }, opts: { jobId: `email-${id(1)}`, delay: 90_000 } },
        { name: 'send', data: { emailId: id(2) }, opts: { jobId: `email-${id(2)}`, delay: 1_500 } },
      ],
    ]);
  });

  it('uses delay 0 for send times in the past', async () => {
    const queue = recordingQueue();
    await createQueueEnqueuer(queue, () => NOW).enqueue([{ emailId: id(1), sendAt: new Date(NOW - 30_000) }]);
    assert.equal(queue.calls[0]?.[0]?.opts?.delay, 0);
  });

  it('splits large batches into chunks of 500', async () => {
    const queue = recordingQueue();
    const emails = Array.from({ length: 1201 }, (_, i) => ({ emailId: id(i), sendAt: new Date(NOW) }));
    await createQueueEnqueuer(queue, () => NOW).enqueue(emails);
    assert.deepEqual(queue.calls.map((c) => c.length), [500, 500, 201]);
  });

  it('replaces finished jobs with the same id, but leaves pending ones alone', async () => {
    const queue = recordingQueue({ [emailJobId(id(1))]: 'completed', [emailJobId(id(2))]: 'failed', [emailJobId(id(3))]: 'delayed' });
    const emails = [1, 2, 3, 4].map((n) => ({ emailId: id(n), sendAt: new Date(NOW) }));
    await createQueueEnqueuer(queue, () => NOW).enqueue(emails);
    assert.deepEqual(queue.removed.sort(), [emailJobId(id(1)), emailJobId(id(2))]);
    assert.equal(queue.calls[0]?.length, 4, 'BullMQ ignores the add for the still-pending job');
  });

  it('skips the lookup for brand-new emails', async () => {
    const queue = recordingQueue({ [emailJobId(id(1))]: 'completed' });
    await createQueueEnqueuer(queue, () => NOW).enqueue([{ emailId: id(1), sendAt: new Date(NOW) }], { replaceFinished: false });
    assert.deepEqual(queue.removed, []);
  });

  it('discards only jobs that have not started', async () => {
    const queue = recordingQueue({ [emailJobId(id(1))]: 'delayed', [emailJobId(id(2))]: 'active', [emailJobId(id(3))]: 'waiting' });
    await createQueueEnqueuer(queue, () => NOW).discard([id(1), id(2), id(3), id(4)]);
    assert.deepEqual(queue.removed.sort(), [emailJobId(id(1)), emailJobId(id(3))]);
  });

  it('job ids contain no ":" (forbidden by BullMQ)', () => {
    assert.equal(emailJobId(id(7)).includes(':'), false);
  });
});
