// Scenarios 6-8: real SMTP replies from a local server, handled by a real worker process.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { emailJobId } from '../../src/queue/email-queue.js';
import { waitFor } from '../helpers/integration.js';
import { childEnv, startProcess, type ManagedProcess } from '../helpers/processes.js';
import { createReliabilityContext, newDiagnosticsSubject, scheduleBatch, sleep, waitForStatus, withDiagnostics } from '../helpers/reliability.js';
import { startSmtpSink, type SmtpSink } from '../helpers/smtp-sink.js';

const ctx = createReliabilityContext();
let sink: SmtpSink;
const running: ManagedProcess[] = [];

function worker(): ManagedProcess {
  const p = startProcess('worker', childEnv());
  running.push(p);
  return p;
}

const events = async (emailId: string) =>
  (await ctx.db.prisma.emailEvent.findMany({ where: { emailId }, orderBy: { id: 'asc' } })).map((e) => e.type);

before(async () => {
  sink = await startSmtpSink();
});
beforeEach(async () => {
  await Promise.all(running.splice(0).map((p) => p.kill()));
  await ctx.reset();
  sink.received.clear();
  sink.accepted.clear();
  sink.setPolicy(() => 'accept');
});
after(async () => {
  await Promise.all(running.splice(0).map((p) => p.kill()));
  await sink.close();
  await ctx.close();
});

describe('SMTP failures', () => {
  it('6. 421, 421, then 250: retried with backoff and SENT after 3 attempts, delivered once', async () => {
    const subject = newDiagnosticsSubject(sink);
    await withDiagnostics('scenario 6', ctx, subject, async () => {
    sink.setPolicy((_id, attempt) => (attempt <= 2 ? { code: 421, message: 'Try again later' } : 'accept'));
    const w = worker();
    subject.processes.push(w);
    const { emailIds, messageIds } = await scheduleBatch(ctx, { count: 1, sendInMs: 0, smtpPort: sink.port });
    subject.emailIds.push(...emailIds);
    subject.messageIds.push(...messageIds);
    const [email] = await waitForStatus(ctx, emailIds, 'SENT', 20_000);
    subject.marks.sentObservedAt = new Date().toISOString();

    assert.equal(email!.attempts, 3);
    assert.equal(sink.received.get(messageIds[0]!), 3);
    assert.equal(sink.accepted.get(messageIds[0]!), 1);
    assert.deepEqual(await events(emailIds[0]!), ['scheduled', 'processing', 'retry_scheduled', 'processing', 'retry_scheduled', 'processing', 'sent']);
    const retries = w.logs.filter((l) => l.msg === 'Temporary send failure; retry scheduled');
    assert.equal(retries.length, 2);
    await w.shutdown();
    });
  });

  it('7. 550: FAILED after one attempt, no retry, job failed in BullMQ', async () => {
    sink.setPolicy(() => ({ code: 550, message: 'Mailbox unavailable' }));
    const w = worker();
    const { emailIds, messageIds } = await scheduleBatch(ctx, { count: 1, sendInMs: 0, smtpPort: sink.port });
    const [email] = await waitForStatus(ctx, emailIds, 'FAILED');
    await sleep(1500); // would be enough for a retry with 500 ms backoff

    assert.equal(email!.attempts, 1);
    assert.match(email!.lastError ?? '', /550 Mailbox unavailable/);
    assert.equal(sink.received.get(messageIds[0]!), 1);
    assert.equal(await ctx.queue.getJobState(emailJobId(emailIds[0]!)), 'failed');
    await w.shutdown();
  });

  it('8. worker crashes after the server received the message but before the result was saved: UNKNOWN, never resent', async () => {
    const subject = newDiagnosticsSubject(sink);
    await withDiagnostics('scenario 8', ctx, subject, async () => {
    sink.setPolicy(() => 'hold'); // the server takes the message and never replies
    const first = worker();
    subject.processes.push(first);
    const { emailIds, messageIds } = await scheduleBatch(ctx, { count: 1, sendInMs: 0, smtpPort: sink.port });
    subject.emailIds.push(...emailIds);
    subject.messageIds.push(...messageIds);
    await waitFor(async () => sink.received.get(messageIds[0]!) === 1, 15_000);
    subject.marks.receivedBySinkAt = new Date().toISOString();
    await first.kill(); // crash while waiting for the reply
    subject.marks.firstWorkerKilledAt = new Date().toISOString();
    assert.equal((await ctx.db.prisma.email.findUniqueOrThrow({ where: { id: emailIds[0]! } })).status, 'PROCESSING');

    sink.setPolicy(() => 'accept'); // even if a resend were attempted now, it would succeed: it must not happen
    const second = worker();
    subject.processes.push(second);
    const [email] = await waitForStatus(ctx, emailIds, 'UNKNOWN', 30_000); // after the 10 s claim expires
    subject.marks.unknownObservedAt = new Date().toISOString();
    assert.match(email!.lastError ?? '', /outcome unknown/i);

    // BullMQ hands the crashed job to the new worker once its lock expires (~30 s); it must skip it.
    await waitFor(async () => (await ctx.queue.getJobState(emailJobId(emailIds[0]!))) === 'completed', 75_000, 500);
    assert.equal(sink.received.get(messageIds[0]!), 1, 'received exactly once: no automatic resend');
    assert.deepEqual(await events(emailIds[0]!), ['scheduled', 'processing', 'unknown']);
    await second.shutdown();
    });
  });
});
