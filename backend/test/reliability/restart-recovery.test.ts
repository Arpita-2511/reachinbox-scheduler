// Scenarios 1-3 and gate A: restarts, crashes and Redis outages never lose or repeat an email.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { emailJobId } from '../../src/queue/email-queue.js';
import { FakeEnqueuer } from '../helpers/fakes.js';
import { testRedisUrl, waitFor } from '../helpers/integration.js';
import { childEnv, startProcess, type ManagedProcess } from '../helpers/processes.js';
import { createReliabilityContext, scheduleBatch, sleep, waitForStatus } from '../helpers/reliability.js';
import { startSmtpSink, type SmtpSink } from '../helpers/smtp-sink.js';
import { startTcpProxy } from '../helpers/tcp-proxy.js';

const ctx = createReliabilityContext();
let sink: SmtpSink;
const running: ManagedProcess[] = [];

function worker(env = childEnv()): ManagedProcess {
  const p = startProcess('worker', env);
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

function assertDeliveredOnce(messageIds: string[]) {
  for (const id of messageIds) assert.equal(sink.accepted.get(id), 1, `${id} delivered exactly once`);
}

describe('restart recovery', () => {
  it('1. a worker killed before the job is due: the next worker sends every email once, on time', async () => {
    const { emailIds, messageIds, scheduledAt } = await scheduleBatch(ctx, { count: 3, sendInMs: 6000, smtpPort: sink.port });
    const first = worker();
    await first.waitForLog('Worker ready');
    await first.kill(); // crash: no shutdown handlers run

    const second = worker();
    await second.waitForLog('Worker ready');
    const sent = await waitForStatus(ctx, emailIds, 'SENT', 20_000);
    for (const email of sent) {
      assert.ok(email.sentAt!.getTime() >= scheduledAt.getTime() - 250, 'not sent early');
      assert.ok(email.sentAt!.getTime() <= scheduledAt.getTime() + 5000, 'sent within 5 s of the scheduled time');
      assert.equal(email.attempts, 1);
    }
    assertDeliveredOnce(messageIds);
  });

  it('2. the API "crashed" after saving but before queueing: the worker\'s relay publishes the jobs', async () => {
    const lostEnqueue = new FakeEnqueuer();
    lostEnqueue.failWith = new Error('simulated crash before enqueue');
    const { emailIds, messageIds } = await scheduleBatch(ctx, { count: 2, sendInMs: 1500, smtpPort: sink.port, enqueuer: lostEnqueue });
    assert.equal(await ctx.db.prisma.outboxMessage.count({ where: { publishedAt: null } }), 2);
    assert.equal(await ctx.queue.getJobState(emailJobId(emailIds[0]!)), 'unknown', 'no job exists yet');

    const w = worker();
    await w.waitForLog('Outbox rows published');
    await waitForStatus(ctx, emailIds, 'SENT');
    assertDeliveredOnce(messageIds);
    assert.equal(await ctx.db.prisma.outboxMessage.count({ where: { publishedAt: null } }), 0);
  });

  it('3. Redis lost every job: the reconciler rebuilds them from PostgreSQL at startup', async () => {
    const { emailIds, messageIds, scheduledAt } = await scheduleBatch(ctx, { count: 3, sendInMs: 5000, smtpPort: sink.port });
    assert.equal((await ctx.queue.getJobCounts('delayed')).delayed, 3);
    await ctx.queue.obliterate({ force: true }); // simulated Redis data loss (test DB 15 only)
    assert.equal((await ctx.queue.getJobCounts('delayed')).delayed, 0);

    const w = worker();
    const repaired = await w.waitForLog('Reconciler repaired queue state');
    assert.equal(repaired.requeued, 3);
    assert.equal((await ctx.queue.getJobCounts('delayed')).delayed, 3, 'jobs re-created as delayed, not run early');
    const sent = await waitForStatus(ctx, emailIds, 'SENT');
    assert.ok(sent.every((e) => e.sentAt!.getTime() >= scheduledAt.getTime() - 250), 'original schedule preserved');
    assertDeliveredOnce(messageIds);
  });

  it('gate A: a worker that keeps running through a Redis outage recovers by itself (no restart)', async () => {
    const [, redisPort] = /:(\d+)\//.exec(testRedisUrl()) ?? [];
    const proxy = await startTcpProxy(Number(redisPort));
    const w = worker(childEnv({ REDIS_URL: `redis://127.0.0.1:${proxy.port}/15` }));
    try {
      await w.waitForLog('Worker ready');
      const pid = w.child.pid;

      // Queued before the outage, due during it.
      const early = await scheduleBatch(ctx, { count: 1, sendInMs: 2000, smtpPort: sink.port });
      await proxy.cut();
      const outageStartedAt = Date.now();
      // Scheduled during the outage: the API could not queue it (its enqueue failed), only the outbox has it.
      const apiDown = new FakeEnqueuer();
      apiDown.failWith = new Error('Connection is closed');
      const during = await scheduleBatch(ctx, { count: 1, sendInMs: 0, smtpPort: sink.port, enqueuer: apiDown });

      await sleep(4000);
      assert.equal(sink.accepted.size, 0, 'nothing can be processed while Redis is unreachable');
      await proxy.restore();
      const restoredAt = Date.now();

      const ids = [...early.emailIds, ...during.emailIds];
      const sent = await waitForStatus(ctx, ids, 'SENT', 60_000);
      assert.equal(w.child.pid, pid);
      assert.equal(w.child.exitCode, null, 'the same worker process is still running');
      assert.ok(sent.every((e) => e.sentAt!.getTime() >= restoredAt), 'sent after Redis came back');
      assert.ok(restoredAt - outageStartedAt >= 4000);
      assertDeliveredOnce([...early.messageIds, ...during.messageIds]);
      // Whichever recovery path ran first (relay or reconciler), the relay settles its row on its next pass.
      assert.ok(w.logs.some((l) => l.msg === 'Reconciler repaired queue state' || l.msg === 'Outbox rows published'));
      await waitFor(async () => (await ctx.db.prisma.outboxMessage.count({ where: { publishedAt: null } })) === 0, 20_000);
      await w.shutdown();
    } catch (err) {
      // Worker log excerpt for diagnosis.
      console.log(w.logs.map((l) => [l.time, l.msg, l.emailId, l.err ? JSON.stringify(l.err).slice(0, 160) : ''].join(' ')).join('\n'));
      throw err;
    } finally {
      await proxy.cut();
    }
  });
});
