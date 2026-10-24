// Rate limiter against real Redis (test DB 15) with a fixed clock; no waiting for real windows.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, describe, it } from 'node:test';
import { Redis } from 'ioredis';
import { createSendSlotLimiter, type ReservationRequest, type SendSlotLimiter } from '../../src/rate-limit/send-slot-limiter.js';
import { testRedisUrl } from '../helpers/integration.js';

const WINDOW = 60_000;
const T0 = Math.floor(Date.now() / WINDOW) * WINDOW + WINDOW; // start of a future window
const redis = new Redis(testRedisUrl(), { maxRetriesPerRequest: 1 });
const extraConnections: Redis[] = [];
let prefix: string;
let limiter: SendSlotLimiter;

function make(options: { maxGlobalPerWindow?: number; connection?: Redis } = {}) {
  return createSendSlotLimiter(options.connection ?? redis, { windowMs: WINDOW, maxGlobalPerWindow: options.maxGlobalPerWindow ?? 0, keyPrefix: prefix });
}

/** A request with generous defaults; override what a test is about. */
function req(emailId: string, overrides: Partial<ReservationRequest> = {}): ReservationRequest {
  return {
    emailId, senderId: 'sender-1', batchId: 'batch-1', earliestMs: T0, nowMs: T0,
    senderLimit: 1000, batchLimit: 1000, senderGapMs: 0, batchGapMs: 0, ordered: true, ...overrides,
  };
}

const windowOf = (slot: number) => Math.floor(slot / WINDOW) * WINDOW;

beforeEach(() => {
  prefix = `test:rl:limiter:${randomUUID()}:`;
  limiter = make();
});
after(async () => {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'test:rl:limiter:*', 'COUNT', 1000);
    cursor = next;
    if (keys.length) await redis.del(...keys);
  } while (cursor !== '0');
  redis.disconnect();
  for (const c of extraConnections) c.disconnect();
});

describe('window limits', () => {
  it('lets the Nth email in a window send now and moves the N+1th to the next window', async () => {
    const results = [];
    for (let i = 1; i <= 4; i++) results.push(await limiter.reserve(req(`e${i}`, { senderLimit: 3, batchLimit: 3 })));
    assert.deepEqual(results.map((r) => r.slotMs), [T0, T0, T0, T0 + WINDOW]);
    assert.deepEqual(results.map((r) => r.senderLimitReached), [false, false, true, false], 'the 3rd fills the sender limit');
    assert.equal(results[3]!.reason, 'sender_limit');
    assert.equal(results[3]!.windowStartMs, T0 + WINDOW);
  });

  it('enforces the batch limit without blocking another batch of the same sender', async () => {
    const a = [];
    for (let i = 1; i <= 3; i++) a.push(await limiter.reserve(req(`a${i}`, { batchId: 'A', batchLimit: 2, senderLimit: 10 })));
    assert.deepEqual(a.map((r) => r.slotMs), [T0, T0, T0 + WINDOW]);
    assert.equal(a[2]!.reason, 'batch_limit');
    assert.equal(a[2]!.senderLimitReached, false);
    const b = await limiter.reserve(req('b1', { batchId: 'B', batchLimit: 2, senderLimit: 10 }));
    assert.equal(b.slotMs, T0, 'batch B still gets the current window');
  });

  it('enforces the optional global limit across senders', async () => {
    const global = make({ maxGlobalPerWindow: 2 });
    const slots = [];
    for (const [i, sender] of ['s1', 's2', 's3'].entries()) slots.push(await global.reserve(req(`g${i}`, { senderId: sender, batchId: sender })));
    assert.deepEqual(slots.map((r) => r.slotMs), [T0, T0, T0 + WINDOW]);
    assert.equal(slots[2]!.reason, 'global_limit');
    // 0 disables the global cap (separate batches: batch order would otherwise apply).
    for (const [i, sender] of ['s1', 's2', 's3'].entries()) assert.equal((await limiter.reserve(req(`n${i}`, { senderId: sender, batchId: `n-${sender}` }))).slotMs, T0);
  });

  it('distributes 1000 emails due at once across five windows of 200, reserving each once', async () => {
    const results = [];
    for (let i = 0; i < 1000; i++) results.push(await limiter.reserve(req(`bulk${i}`, { senderLimit: 200, batchLimit: 200, senderGapMs: 10, batchGapMs: 10 })));
    const perWindow = new Map<number, number>();
    for (const r of results) perWindow.set(windowOf(r.slotMs), (perWindow.get(windowOf(r.slotMs)) ?? 0) + 1);
    assert.deepEqual([...perWindow.entries()].sort((x, y) => x[0] - y[0]).map(([w, n]) => [(w - T0) / WINDOW, n]), [[0, 200], [1, 200], [2, 200], [3, 200], [4, 200]]);
    assert.ok(results.every((r) => r.status === 'reserved'), 'each email reserved exactly once');
    const slots = results.map((r) => r.slotMs);
    assert.ok(slots.every((s, i) => i === 0 || s - slots[i - 1]! >= 10), 'order kept and 10 ms apart');
    assert.equal(results.filter((r) => r.senderLimitReached).length, 5, 'each window is filled once');
  });
});

describe('spacing', () => {
  it('keeps the sender-wide minimum gap between sends of different batches', async () => {
    const x = await limiter.reserve(req('x', { batchId: 'X', senderGapMs: 1000 }));
    const y = await limiter.reserve(req('y', { batchId: 'Y', senderGapMs: 1000 }));
    const z = await limiter.reserve(req('z', { batchId: 'Z', senderGapMs: 1000, earliestMs: T0 + 500 }));
    assert.deepEqual([x.slotMs, y.slotMs, z.slotMs], [T0, T0 + 1000, T0 + 2000]);
    assert.equal(y.reason, 'sender_gap');
  });

  it('adds the batch gap within a batch while other batches can use the slots in between', async () => {
    const a1 = await limiter.reserve(req('a1', { batchId: 'A', senderGapMs: 1000, batchGapMs: 3000 }));
    const a2 = await limiter.reserve(req('a2', { batchId: 'A', senderGapMs: 1000, batchGapMs: 3000 }));
    const b1 = await limiter.reserve(req('b1', { batchId: 'B', senderGapMs: 1000, batchGapMs: 1000 }));
    assert.equal(a2.slotMs - a1.slotMs, 3000);
    assert.equal(b1.slotMs, T0 + 1000, 'batch B fits between A1 and A2, 1 s from each');
  });

  it('keeps emails of a batch in request order even when they are due at the same time', async () => {
    const slots = [];
    for (let i = 0; i < 5; i++) slots.push((await limiter.reserve(req(`o${i}`, { batchGapMs: 500 }))).slotMs);
    assert.deepEqual(slots.map((s) => s - T0), [0, 500, 1000, 1500, 2000]);
  });

  it('never schedules before the email\'s own earliest time', async () => {
    const r = await limiter.reserve(req('late', { earliestMs: T0 + 12_345 }));
    assert.equal(r.slotMs, T0 + 12_345);
    assert.equal(r.reason, 'none');
    assert.equal(r.nowMs, T0, 'reports the clock it used');
  });

  it('uses Redis server time when no clock is given', async () => {
    const { nowMs: _fixed, ...rest } = req('server-clock', { earliestMs: 0 });
    const before = Date.now();
    const r = await limiter.reserve(rest);
    assert.ok(Math.abs(r.nowMs - before) < 5000, 'Redis TIME is close to the local clock');
    assert.equal(r.slotMs, r.nowMs, "due now: the slot is the limiter's current time");
  });
});

describe('idempotency and release', () => {
  it('returns the existing reservation for a repeated request without counting it twice', async () => {
    const first = await limiter.reserve(req('dup', { senderLimit: 2, batchLimit: 2 }));
    const again = await limiter.reserve(req('dup', { senderLimit: 2, batchLimit: 2, nowMs: T0 + 5000 }));
    assert.equal(first.status, 'reserved');
    assert.deepEqual({ ...again, status: 'reserved', nowMs: first.nowMs }, first, 'same binding');
    assert.equal(again.status, 'existing');
    assert.equal(again.nowMs, T0 + 5000, 'each call reports the clock it used');
    const other = await limiter.reserve(req('other', { senderLimit: 2, batchLimit: 2 }));
    assert.equal(other.slotMs, T0, 'the repeat did not use up the second place in the window');
  });

  it('a deferred email that fires again gets its reserved slot, not another one', async () => {
    await limiter.reserve(req('d1', { senderLimit: 1, batchLimit: 1 }));
    const deferred = await limiter.reserve(req('d2', { senderLimit: 1, batchLimit: 1 }));
    assert.equal(deferred.slotMs, T0 + WINDOW);
    const fired = await limiter.reserve(req('d2', { senderLimit: 1, batchLimit: 1, nowMs: T0 + WINDOW, earliestMs: T0 + WINDOW }));
    assert.equal(fired.status, 'existing');
    assert.equal(fired.slotMs, T0 + WINDOW);
    assert.equal(await redis.get(`${prefix}count:sender:sender-1:${T0 + WINDOW}`), '1', 'the deferral counted once, in its own window');
  });

  it('retry release frees the binding and spacing entry; the retry reserves anew and counts again (D2, D4)', async () => {
    const limits = { senderLimit: 3, batchLimit: 3, senderGapMs: 1000 };
    const attempt1 = await limiter.reserve(req('r', limits));
    assert.equal(await limiter.release({ emailId: 'r', senderId: 'sender-1', batchId: 'batch-1' }, { mode: 'retry', expectedSlotMs: attempt1.slotMs }), true);
    const attempt2 = await limiter.reserve(req('r', { ...limits, ordered: false, earliestMs: T0 }));
    assert.equal(attempt2.status, 'reserved');
    assert.equal(attempt2.slotMs, T0, 'the freed spacing entry no longer blocks the slot');
    assert.equal(await redis.get(`${prefix}count:sender:sender-1:${T0}`), '2', 'the failed attempt still counts; the retry counts again');
    const third = await limiter.reserve(req('s', limits));
    assert.equal(third.slotMs, T0 + 1000);
    assert.equal(third.senderLimitReached, true, 'the window is full after 3 reserved attempts');
  });

  it('release only affects the named email and the expected slot', async () => {
    const mine = await limiter.reserve(req('mine', { senderGapMs: 1000 }));
    const theirs = await limiter.reserve(req('theirs', { senderGapMs: 1000 }));
    assert.equal(await limiter.release({ emailId: 'mine', senderId: 'sender-1', batchId: 'batch-1' }, { mode: 'retry', expectedSlotMs: mine.slotMs + 1 }), false, 'wrong slot: nothing released');
    assert.equal(await limiter.release({ emailId: 'nobody', senderId: 'sender-1', batchId: 'batch-1' }, { mode: 'retry' }), false);
    assert.equal(await limiter.release({ emailId: 'mine', senderId: 'sender-1', batchId: 'batch-1' }, { mode: 'retry' }), true);
    const next = await limiter.reserve(req('next', { senderGapMs: 1000, earliestMs: theirs.slotMs }));
    assert.equal(next.slotMs, theirs.slotMs + 1000, "the other email's spacing entry is intact");
  });

  it('consume release keeps the spacing entry of a send that happened', async () => {
    const sent = await limiter.reserve(req('sent', { senderGapMs: 2000 }));
    await limiter.release({ emailId: 'sent', senderId: 'sender-1', batchId: 'batch-1' }, { mode: 'consume', expectedSlotMs: sent.slotMs });
    const after = await limiter.reserve(req('after', { senderGapMs: 2000, batchId: 'other' }));
    assert.equal(after.slotMs, T0 + 2000);
  });
});

describe('concurrency', () => {
  it('callers on separate Redis connections never exceed a window limit or the gap', async () => {
    const connections = Array.from({ length: 6 }, () => new Redis(testRedisUrl(), { maxRetriesPerRequest: 1 }));
    extraConnections.push(...connections);
    const limiters = connections.map((connection) => make({ connection }));
    const results = await Promise.all(
      Array.from({ length: 300 }, (_, i) =>
        limiters[i % limiters.length]!.reserve(req(`c${i}`, { batchId: `B${i % 3}`, senderLimit: 50, batchLimit: 50, senderGapMs: 5 })),
      ),
    );
    const perWindow = new Map<number, number>();
    for (const r of results) perWindow.set(windowOf(r.slotMs), (perWindow.get(windowOf(r.slotMs)) ?? 0) + 1);
    assert.ok([...perWindow.values()].every((n) => n <= 50), `no window over 50: ${JSON.stringify([...perWindow.values()])}`);
    assert.equal([...perWindow.values()].reduce((a, b) => a + b, 0), 300);
    const sorted = results.map((r) => r.slotMs).sort((a, b) => a - b);
    assert.ok(sorted.every((s, i) => i === 0 || s - sorted[i - 1]! >= 5), 'sender gap held under contention');
    assert.equal(new Set(results.map((r) => r.slotMs)).size, 300);
  });

  it('concurrent repeats of the same email produce one reservation', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => limiter.reserve(req('same'))));
    assert.equal(results.filter((r) => r.status === 'reserved').length, 1);
    assert.equal(new Set(results.map((r) => r.slotMs)).size, 1);
  });
});

describe('failures', () => {
  it('reports Redis being unavailable instead of granting a slot', async () => {
    const dead = new Redis('redis://127.0.0.1:1/0', { maxRetriesPerRequest: 0, retryStrategy: () => null, lazyConnect: true });
    dead.on('error', () => undefined);
    extraConnections.push(dead);
    await assert.rejects(make({ connection: dead }).reserve(req('x')), { name: 'RateLimiterError' });
  });
});
