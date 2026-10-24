// Scenarios 4, 5 and 9: duplicate jobs, competing workers and cancellation never cause a second send.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { emailJobId } from '../../src/queue/email-queue.js';
import { childEnv, startProcess, type ManagedProcess } from '../helpers/processes.js';
import { createReliabilityContext, scheduleBatch, sleep, waitForStatus } from '../helpers/reliability.js';
import { startSmtpSink, type SmtpSink } from '../helpers/smtp-sink.js';

const ctx = createReliabilityContext();
let sink: SmtpSink;
const running: ManagedProcess[] = [];

function worker(): ManagedProcess {
  const p = startProcess('worker', childEnv());
  running.push(p);
  return p;
}

before(async () => {
  sink = await startSmtpSink();
});
beforeEach(async () => {
  await Promise.all(running.splice(0).map((p) => p.kill()));
  await ctx.reset();
  sink.received.clear();
  sink.accepted.clear();
});
after(async () => {
  await Promise.all(running.splice(0).map((p) => p.kill()));
  await sink.close();
  await ctx.close();
});

describe('duplicates', () => {
  it('4. adding the same job repeatedly keeps one job; re-adding after delivery does not resend', async () => {
    const { emailIds, messageIds } = await scheduleBatch(ctx, { count: 1, sendInMs: 3000, smtpPort: sink.port });
    const job = { emailId: emailIds[0]!, sendAt: new Date(Date.now() + 3000) };
    await ctx.enqueuer.enqueue([job]);
    await ctx.enqueuer.enqueue([job, job]);
    assert.equal((await ctx.queue.getJobCounts('delayed')).delayed, 1);

    const w = worker();
    await waitForStatus(ctx, emailIds, 'SENT');
    await ctx.enqueuer.enqueue([{ ...job, sendAt: new Date() }]); // replaces the completed job
    await sleep(2000);
    assert.equal(await ctx.queue.getJobState(emailJobId(emailIds[0]!)), 'completed');
    assert.equal(sink.received.get(messageIds[0]!), 1, 'the re-added job was skipped, not sent');
    await w.shutdown();
  });

  it('5. two worker processes on the same queue send each email exactly once', async () => {
    const a = worker();
    const b = worker();
    await Promise.all([a.waitForLog('Worker ready'), b.waitForLog('Worker ready')]);
    const { emailIds, messageIds } = await scheduleBatch(ctx, { count: 12, sendInMs: 2000, smtpPort: sink.port });
    // Also publish every job a second time through the relay path.
    await ctx.db.prisma.outboxMessage.createMany({ data: emailIds.map((emailId) => ({ kind: 'ENQUEUE_EMAIL' as const, payload: { emailId } })) });

    const sent = await waitForStatus(ctx, emailIds, 'SENT', 30_000);
    assert.ok(sent.every((e) => e.attempts === 1));
    for (const id of messageIds) assert.equal(sink.received.get(id), 1, `${id} sent once`);
    const sentBy = (p: ManagedProcess) => p.logs.filter((l) => l.msg === 'Email sent').length;
    assert.equal(sentBy(a) + sentBy(b), 12);
    await Promise.all([a.shutdown(), b.shutdown()]);
  });

  it('9. a cancelled email is never sent', async () => {
    const w = worker();
    await w.waitForLog('Worker ready');
    const { agent, emailIds, messageIds } = await scheduleBatch(ctx, { count: 2, sendInMs: 3000, smtpPort: sink.port });
    const res = await agent.post(`/api/emails/${emailIds[0]}/cancel`).expect(200);
    assert.equal(res.body.email.status, 'CANCELLED');
    assert.equal(await ctx.queue.getJobState(emailJobId(emailIds[0]!)), 'unknown', 'job removed from Redis');

    await waitForStatus(ctx, [emailIds[1]!], 'SENT');
    await sleep(1000);
    assert.equal(sink.received.get(messageIds[0]!), undefined, 'cancelled email never reached SMTP');
    assert.equal(sink.accepted.get(messageIds[1]!), 1);
    assert.equal((await ctx.db.prisma.email.findUniqueOrThrow({ where: { id: emailIds[0]! } })).status, 'CANCELLED');
    await w.shutdown();
  });
});
