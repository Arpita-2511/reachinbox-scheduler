// Phase 5: rate limits and pacing with real worker processes, a short window and a local SMTP server.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createSender, createTestApp, signedInAgent, waitFor } from '../helpers/integration.js';
import { childEnv, startProcess, type ManagedProcess } from '../helpers/processes.js';
import { createReliabilityContext, newDiagnosticsSubject, waitForStatus, withDiagnostics } from '../helpers/reliability.js';
import { startSmtpSink, type SmtpSink } from '../helpers/smtp-sink.js';

const WINDOW_MS = 5000;
const SENDER_GAP_MS = 100;
const ctx = createReliabilityContext();
let sink: SmtpSink;
const running: ManagedProcess[] = [];

function worker(overrides: Record<string, string>): ManagedProcess {
  const p = startProcess('worker', childEnv({ RATE_LIMIT_WINDOW_MS: String(WINDOW_MS), MIN_DELAY_BETWEEN_EMAILS_MS: String(SENDER_GAP_MS), WORKER_CONCURRENCY: '5', ...overrides }));
  running.push(p);
  return p;
}

/** One user with one sender (pointing at the SMTP sink), and an API session for scheduling. */
async function sender() {
  const label = `u${randomUUID().slice(0, 8)}`;
  const user = await ctx.db.prisma.user.create({ data: { email: `${label}@test.local`, name: label } });
  const account = await createSender(ctx.db, user.id, label, { smtpHost: '127.0.0.1', smtpPort: sink.port });
  const agent = await signedInAgent(createTestApp(ctx.db, ctx.enqueuer), user.email);
  return {
    senderId: account.id,
    async batch(count: number, extra: Record<string, unknown> = {}, tag = 'b') {
      const res = await agent.post('/api/batches').send({
        recipients: Array.from({ length: count }, (_, i) => `${tag}${i}@example.com`),
        subject: `Rate test ${tag}`, body: 'Hello', scheduledAt: new Date().toISOString(), ...extra,
      }).expect(201);
      return res.body.batch.emails.map((e: { id: string }) => e.id) as string[];
    },
  };
}

/** Reserved slot of each send attempt (from its "processing" event), by email. */
async function attemptSlots(emailIds: string[]) {
  const events = await ctx.db.prisma.emailEvent.findMany({ where: { emailId: { in: emailIds }, type: 'processing' }, orderBy: { id: 'asc' } });
  return events.map((e) => ({ emailId: e.emailId, slot: Date.parse((e.detail as { slot: string }).slot) }));
}

const windowOf = (ms: number) => Math.floor(ms / WINDOW_MS) * WINDOW_MS;
function perWindow(slots: number[]) {
  const counts = new Map<number, number>();
  for (const s of slots) counts.set(windowOf(s), (counts.get(windowOf(s)) ?? 0) + 1);
  return [...counts.values()];
}
const messageId = (emailId: string) => `<${emailId}@ethereal.email>`;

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

describe('rate limits across worker processes', () => {
  it('two workers x concurrency 5, 50 emails: no window over the limit, gaps kept, deferred jobs stay queued, each sent once', async () => {
    const subject = newDiagnosticsSubject(sink);
    await withDiagnostics('rate limits: 50 emails', ctx, subject, async () => {
      const limit = 10;
      const a = worker({ MAX_EMAILS_PER_HOUR_PER_SENDER: String(limit) });
      const b = worker({ MAX_EMAILS_PER_HOUR_PER_SENDER: String(limit) });
      subject.processes.push(a, b);
      await Promise.all([a.waitForLog('Worker ready'), b.waitForLog('Worker ready')]);

      const s = await sender();
      const batchA = await s.batch(30, { delayBetweenMs: 300 }, 'a'); // batch gap 300 ms
      const batchB = await s.batch(20, {}, 'b'); // sender-wide gap only
      const all = [...batchA, ...batchB];
      subject.emailIds.push(...all.slice(0, 3));
      subject.messageIds.push(...all.slice(0, 3).map(messageId));

      // While the backlog is being worked off, deferred emails are durable and their jobs are queued.
      const snapshot = await waitFor(async () => {
        const deferred = await ctx.db.prisma.email.count({ where: { id: { in: all }, status: 'DEFERRED' } });
        return deferred >= 10 ? deferred : null;
      }, 20_000, 200);
      const delayed = (await ctx.queue.getJobCounts("delayed")).delayed ?? 0;
      assert.ok(delayed >= snapshot - 5, `deferred emails have delayed jobs (deferred=${snapshot}, delayed=${delayed})`);
      subject.marks.deferredSnapshot = `${snapshot} deferred, ${delayed} delayed`;

      const sent = await waitForStatus(ctx, all, 'SENT', 90_000);
      const slots = await attemptSlots(all);
      assert.equal(slots.length, 50, 'one attempt per email');
      assert.ok(perWindow(slots.map((x) => x.slot)).every((n) => n <= limit), `per-window counts: ${perWindow(slots.map((x) => x.slot))}`);

      const sorted = slots.map((x) => x.slot).sort((x, y) => x - y);
      assert.ok(sorted.every((t, i) => i === 0 || t - sorted[i - 1]! >= SENDER_GAP_MS), 'sender-wide gap between all sends, across batches');
      const slotOf = new Map(slots.map((x) => [x.emailId, x.slot]));
      const aSlots = batchA.map((id) => slotOf.get(id)!);
      const aSorted = [...aSlots].sort((x, y) => x - y);
      assert.ok(aSorted.every((t, i) => i === 0 || t - aSorted[i - 1]! >= 300), 'batch A: every two sends at least 300 ms apart');
      // Order (RATE-07, I-05): only jobs running at the same time may swap, so no email moves further
      // from its recipient position than the number of jobs that can run at once (2 workers x 5).
      const rank = new Map(aSorted.map((t, i) => [t, i]));
      const displacement = aSlots.map((t, i) => Math.abs(rank.get(t)! - i));
      assert.ok(Math.max(...displacement) <= 10, `batch A order kept within concurrency: max displacement ${Math.max(...displacement)}`);
      subject.marks.batchAMaxDisplacement = String(Math.max(...displacement));

      for (const email of sent) {
        const slot = slotOf.get(email.id)!;
        assert.ok(email.sentAt!.getTime() >= slot - 250, 'not sent before its reserved slot');
        assert.ok(email.sentAt!.getTime() - slot <= 5000, 'sent within 5 s of its reserved slot (CORE-04)');
        assert.equal(email.attempts, 1);
        assert.equal(sink.accepted.get(messageId(email.id)), 1, 'delivered exactly once');
      }
      assert.ok(perWindow(sorted).length >= 5, 'the backlog spread over at least 5 windows');

      // SLACK-03 trigger: exactly one durable event per window the sender filled, de-duplicated across
      // both workers, each SKIPPED because this user has no Slack connection (SLACK-04).
      const filledWindows = new Set([...new Map(sorted.map((t) => [windowOf(t), 0])).keys()].filter((w) => sorted.filter((t) => windowOf(t) === w).length === limit));
      const events = await waitFor(async () => {
        const rows = await ctx.db.prisma.rateLimitEvent.findMany({ where: { senderId: s.senderId } });
        return rows.length === filledWindows.size && rows.every((r) => r.notificationStatus === 'SKIPPED') ? rows : null;
      }, 20_000, 200);
      assert.deepEqual(new Set(events.map((e) => e.windowStart.getTime())), filledWindows);
      const skippedLogs = [...a.logs, ...b.logs].filter((l) => l.msg === 'Slack not connected; notification skipped').length;
      assert.equal(skippedLogs, filledWindows.size, 'one notification handled per filled window');
      assert.ok(events.every((e) => e.notificationStatus !== 'SENT'), 'nothing is reported as sent before Phase 6');
      await Promise.all([a.shutdown(), b.shutdown()]);
    });
  });

  it('retries after temporary failures cannot overbook a window (each attempt is a reservation)', async () => {
    const subject = newDiagnosticsSubject(sink);
    await withDiagnostics('rate limits: retries', ctx, subject, async () => {
      const limit = 6;
      sink.setPolicy((_id, attempt) => (attempt === 1 ? { code: 421, message: 'Try again later' } : 'accept'));
      const a = worker({ MAX_EMAILS_PER_HOUR_PER_SENDER: String(limit), SEND_BACKOFF_MS: '500' });
      const b = worker({ MAX_EMAILS_PER_HOUR_PER_SENDER: String(limit), SEND_BACKOFF_MS: '500' });
      subject.processes.push(a, b);
      const s = await sender();
      const ids = await s.batch(12);
      subject.emailIds.push(...ids.slice(0, 3));
      subject.messageIds.push(...ids.slice(0, 3).map(messageId));

      const sent = await waitForStatus(ctx, ids, 'SENT', 90_000);
      const slots = await attemptSlots(ids);
      assert.equal(slots.length, 24, 'two reserved attempts per email');
      assert.ok(perWindow(slots.map((x) => x.slot)).every((n) => n <= limit), `per-window attempts: ${perWindow(slots.map((x) => x.slot))}`);
      assert.ok(sent.every((e) => e.attempts === 2));
      for (const id of ids) {
        assert.equal(sink.received.get(messageId(id)), 2);
        assert.equal(sink.accepted.get(messageId(id)), 1);
      }
      await Promise.all([a.shutdown(), b.shutdown()]);
    });
  });

  it('deferred emails survive a worker crash and the loss of their Redis jobs, and send once at their slots', async () => {
    const subject = newDiagnosticsSubject(sink);
    await withDiagnostics('rate limits: restart', ctx, subject, async () => {
      const first = worker({ MAX_EMAILS_PER_HOUR_PER_SENDER: '2' });
      subject.processes.push(first);
      const s = await sender();
      // Schedule just after a window boundary, with the worker ready, so the first window's 2 sends
      // and the 4 deferrals happen inside one window (a boundary mid-way would send the next 2 at once).
      await first.waitForLog('Worker ready');
      await waitFor(async () => Date.now() % WINDOW_MS < 300, WINDOW_MS + 1000, 20);
      const ids = await s.batch(6);
      subject.emailIds.push(...ids);
      subject.messageIds.push(...ids.map(messageId));

      // Crash once the window's 2 sends are done and the other 4 are deferred (a crash during a send
      // is reliability scenario 8 and ends in UNKNOWN by design).
      const deferred = await waitFor(async () => {
        const rows = await ctx.db.prisma.email.findMany({ where: { id: { in: ids } } });
        const waiting = rows.filter((r) => r.status === 'DEFERRED');
        return rows.filter((r) => r.status === 'SENT').length === 2 && waiting.length === 4 ? waiting : null;
      }, 20_000, 50);
      await first.kill(); // crash with 4 emails deferred
      await ctx.queue.obliterate({ force: true }); // and lose every Redis job (test DB 15 only)
      subject.marks.crashedAt = new Date().toISOString();

      const second = worker({ MAX_EMAILS_PER_HOUR_PER_SENDER: '2' });
      subject.processes.push(second);
      const sent = await waitForStatus(ctx, ids, 'SENT', 60_000);
      const plannedSlot = new Map(deferred.map((e) => [e.id, e.nextAttemptAt!.getTime()]));
      for (const email of sent) {
        const slot = plannedSlot.get(email.id);
        if (slot !== undefined) assert.ok(email.sentAt!.getTime() >= slot - 250, 'deferred email kept its reserved slot');
        assert.equal(sink.accepted.get(messageId(email.id)), 1);
      }
      assert.ok(second.logs.some((l) => l.msg === 'Reconciler repaired queue state'), 'jobs rebuilt from PostgreSQL');
      await second.shutdown();
    });
  });
});
