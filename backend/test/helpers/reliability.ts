import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import type { EmailStatus } from '../../src/generated/prisma/client.js';
import { createEmailQueue, createQueueEnqueuer, emailJobId, type EmailEnqueuer } from '../../src/queue/email-queue.js';
import { DEFAULT_RATE_LIMIT_PREFIX } from '../../src/rate-limit/send-slot-limiter.js';
import type { ManagedProcess } from './processes.js';
import type { SmtpSink } from './smtp-sink.js';
import { createSender, createTestApp, createTestDatabase, resetDatabase, signedInAgent, testRedisUrl, waitFor } from './integration.js';

/** Test database + a real BullMQ queue on Redis DB 15, shared by the reliability tests. */
export function createReliabilityContext() {
  const db = createTestDatabase();
  const producer = new Redis(testRedisUrl(), { maxRetriesPerRequest: 1 });
  const queue = createEmailQueue(producer);
  const enqueuer = createQueueEnqueuer(queue);
  return {
    db,
    queue,
    enqueuer,
    /** Empties the test database and the test queue. Only call while no worker process runs. */
    async reset() {
      await resetDatabase(db);
      await queue.obliterate({ force: true });
      // Rate-limiter state (reservations, counters) of the worker processes, on test Redis DB 15 only.
      let cursor = '0';
      do {
        const [next, keys] = await producer.scan(cursor, 'MATCH', `${DEFAULT_RATE_LIMIT_PREFIX}*`, 'COUNT', 1000);
        cursor = next;
        if (keys.length) await producer.del(...keys);
      } while (cursor !== '0');
    },
    async close() {
      await queue.obliterate({ force: true });
      await queue.close();
      producer.disconnect();
      await db.close();
    },
  };
}
export type ReliabilityContext = ReturnType<typeof createReliabilityContext>;

/** Schedules a batch through the real API for a new user whose sender points at the SMTP sink. */
export async function scheduleBatch(
  ctx: ReliabilityContext,
  options: { count: number; sendInMs: number; smtpPort: number; enqueuer?: EmailEnqueuer },
) {
  const label = `u${randomUUID().slice(0, 8)}`;
  const user = await ctx.db.prisma.user.create({ data: { email: `${label}@test.local`, name: label } });
  await createSender(ctx.db, user.id, label, { smtpHost: '127.0.0.1', smtpPort: options.smtpPort });
  const app = createTestApp(ctx.db, options.enqueuer ?? ctx.enqueuer);
  const agent = await signedInAgent(app, user.email);
  const scheduledAt = new Date(Date.now() + options.sendInMs);
  const res = await agent
    .post('/api/batches')
    .send({
      recipients: Array.from({ length: options.count }, (_, i) => `lead${i}@example.com`),
      subject: 'Reliability test',
      body: 'Hello',
      scheduledAt: scheduledAt.toISOString(),
    })
    .expect(201);
  const emailIds: string[] = res.body.batch.emails.map((e: { id: string }) => e.id);
  return { agent, emailIds, scheduledAt, messageIds: emailIds.map((id) => `<${id}@ethereal.email>`) };
}

/** Waits until every email has the given status; returns the rows. */
export function waitForStatus(ctx: ReliabilityContext, emailIds: string[], status: EmailStatus, timeoutMs = 20_000) {
  return waitFor(async () => {
    const rows = await ctx.db.prisma.email.findMany({ where: { id: { in: emailIds } } });
    return rows.length === emailIds.length && rows.every((r) => r.status === status) ? rows : null;
  }, timeoutMs, 100);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What a failing reliability test should report about. Filled in as the test progresses. */
export interface DiagnosticsSubject {
  emailIds: string[];
  messageIds: string[];
  processes: ManagedProcess[];
  sink?: SmtpSink;
  /** Timestamps of notable test steps, e.g. when a worker was killed. */
  marks: Record<string, string>;
}

export function newDiagnosticsSubject(sink?: SmtpSink): DiagnosticsSubject {
  return { emailIds: [], messageIds: [], processes: [], marks: {}, ...(sink ? { sink } : {}) };
}

/** Snapshot of queue, database, SMTP sink and worker state. Contains no credentials or env values. */
export async function describeState(ctx: ReliabilityContext, subject: DiagnosticsSubject): Promise<string> {
  const out: string[] = [`now: ${new Date().toISOString()}`, `marks: ${JSON.stringify(subject.marks)}`];
  for (const [i, emailId] of subject.emailIds.entries()) {
    const job = await ctx.queue.getJob(emailJobId(emailId));
    const state = job ? await job.getState() : 'missing';
    const jobInfo = job
      ? { state, attemptsStarted: job.attemptsStarted, attemptsMade: job.attemptsMade, stalledCounter: job.stalledCounter,
          failedReason: job.failedReason, delay: job.delay,
          processedOn: job.processedOn && new Date(job.processedOn).toISOString(),
          finishedOn: job.finishedOn && new Date(job.finishedOn).toISOString() }
      : { state };
    const email = await ctx.db.prisma.email.findUnique({ where: { id: emailId }, include: { events: { orderBy: { id: 'asc' } } } });
    out.push(`email ${emailId}`);
    out.push(`  job: ${JSON.stringify(jobInfo)}`);
    if (email) {
      out.push(`  row: ${JSON.stringify({ status: email.status, attempts: email.attempts, scheduledAt: email.scheduledAt, nextAttemptAt: email.nextAttemptAt, leaseUntil: email.leaseUntil, sentAt: email.sentAt, lastError: email.lastError })}`);
      for (const e of email.events) out.push(`  event ${e.createdAt.toISOString()} ${e.type} ${e.fromStatus ?? '-'}->${e.toStatus ?? '-'} ${e.detail ? JSON.stringify(e.detail) : ''}`);
    } else out.push('  row: missing');
    const messageId = subject.messageIds[i];
    if (subject.sink && messageId) out.push(`  sink: received=${subject.sink.received.get(messageId) ?? 0} accepted=${subject.sink.accepted.get(messageId) ?? 0}`);
  }
  for (const p of subject.processes) {
    out.push(`process pid=${p.child.pid} exitCode=${p.child.exitCode} signal=${p.child.signalCode} logLines=${p.logs.length}`);
    for (const l of p.logs.slice(-25)) {
      const err = l.err as { message?: string } | undefined;
      out.push(`  ${l.time ? new Date(Number(l.time)).toISOString() : '-'} ${l.msg ?? ''}${l.emailId ? ` email=${String(l.emailId)}` : ''}${l.jobId ? ` job=${String(l.jobId)}` : ''}${l.reason ? ` reason=${String(l.reason)}` : ''}${err?.message ? ` err=${err.message.slice(0, 160)}` : ''}`);
    }
  }
  return out.join('\n');
}

/** Runs a test body; if it fails, prints a state snapshot before re-throwing the original error. */
export async function withDiagnostics(name: string, ctx: ReliabilityContext, subject: DiagnosticsSubject, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (err) {
    let snapshot: string;
    try {
      snapshot = await describeState(ctx, subject);
    } catch (diagErr) {
      snapshot = `(diagnostics failed: ${diagErr instanceof Error ? diagErr.message : String(diagErr)})`;
    }
    console.log(`\n===== DIAGNOSTICS: ${name} =====\nfailure: ${err instanceof Error ? err.message : String(err)}\n${snapshot}\n===== END DIAGNOSTICS =====`);
    throw err;
  }
}
