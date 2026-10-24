import type { Redis } from 'ioredis';

/**
 * Distributed send-slot limiter. Every send needs a reserved slot; a Redis Lua script finds and
 * reserves it atomically, so any number of workers share the same limits:
 *  - sender-wide minimum gap between any two sends of a sender (all batches);
 *  - batch gap between emails of the same batch, which also keep their order;
 *  - per-window caps for the sender, the batch and (optionally) all senders.
 * A slot counts towards the caps once reserved, even if the SMTP attempt then fails (D4).
 *
 * Keys (all under `prefix`): `res:<email>` binding, `sender:<id>:slots` / `batch:<id>:slots` sorted
 * sets of reserved times, `batch:<id>:last` ordering pointer, `count:<scope>:<window>` counters.
 * Keys are built inside the scripts, which suits the single-node Redis used here (not Cluster).
 */

const FORMAT = `local function fmt(n) return string.format('%.0f', n) end`;

const RESERVE_LUA = `${FORMAT}
local prefix, emailId, senderId, batchId = ARGV[1], ARGV[2], ARGV[3], ARGV[4]
local now
if ARGV[5] == '' then
  local t = redis.call('TIME')
  now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
else
  now = tonumber(ARGV[5])
end
local earliest, windowMs = tonumber(ARGV[6]), tonumber(ARGV[7])
local senderLimit, batchLimit, globalLimit = tonumber(ARGV[8]), tonumber(ARGV[9]), tonumber(ARGV[10])
local senderGap, batchGap, grace = tonumber(ARGV[11]), tonumber(ARGV[12]), tonumber(ARGV[13])
local ordered = ARGV[14] == '1'

local bindingKey = prefix .. 'res:' .. emailId
local existing = redis.call('GET', bindingKey)
if existing then return {'existing', existing, fmt(now)} end

local senderSlots = prefix .. 'sender:' .. senderId .. ':slots'
local batchSlots = prefix .. 'batch:' .. batchId .. ':slots'
local batchLastKey = prefix .. 'batch:' .. batchId .. ':last'
-- Reservations further back than any gap can no longer conflict.
redis.call('ZREMRANGEBYSCORE', senderSlots, '-inf', '(' .. fmt(now - senderGap - windowMs))
redis.call('ZREMRANGEBYSCORE', batchSlots, '-inf', '(' .. fmt(now - batchGap - windowMs))

local t = math.max(now, earliest)
local reason = 'none'
if ordered then
  local last = redis.call('GET', batchLastKey)
  if last and tonumber(last) + batchGap > t then
    t = tonumber(last) + batchGap
    reason = 'batch_order'
  end
end

local function count(key) return tonumber(redis.call('GET', key) or '0') end
local function latestClash(key, gap)
  if gap <= 0 then return nil end
  local hits = redis.call('ZRANGEBYSCORE', key, '(' .. fmt(t - gap), '(' .. fmt(t + gap), 'WITHSCORES')
  if #hits == 0 then return nil end
  return tonumber(hits[#hits])
end
local function moved(r) reason = r end

local found = false
for i = 1, 100000 do
  local w = math.floor(t / windowMs) * windowMs
  if count(prefix .. 'count:sender:' .. senderId .. ':' .. fmt(w)) >= senderLimit then
    t = w + windowMs; moved('sender_limit')
  elseif count(prefix .. 'count:batch:' .. batchId .. ':' .. fmt(w)) >= batchLimit then
    t = w + windowMs; moved('batch_limit')
  elseif globalLimit > 0 and count(prefix .. 'count:global:' .. fmt(w)) >= globalLimit then
    t = w + windowMs; moved('global_limit')
  else
    local clash = latestClash(senderSlots, senderGap)
    if clash then
      t = clash + senderGap; moved('sender_gap')
    else
      clash = latestClash(batchSlots, batchGap)
      if clash then
        t = clash + batchGap; moved('batch_gap')
      else
        found = true
        break
      end
    end
  end
end
if not found then return {'no_slot', '', fmt(now)} end

local w = math.floor(t / windowMs) * windowMs
local counterTtl = w + 2 * windowMs - now
local senderCount = redis.call('INCR', prefix .. 'count:sender:' .. senderId .. ':' .. fmt(w))
redis.call('PEXPIRE', prefix .. 'count:sender:' .. senderId .. ':' .. fmt(w), counterTtl)
redis.call('INCR', prefix .. 'count:batch:' .. batchId .. ':' .. fmt(w))
redis.call('PEXPIRE', prefix .. 'count:batch:' .. batchId .. ':' .. fmt(w), counterTtl)
if globalLimit > 0 then
  redis.call('INCR', prefix .. 'count:global:' .. fmt(w))
  redis.call('PEXPIRE', prefix .. 'count:global:' .. fmt(w), counterTtl)
end

local member = emailId .. ':' .. fmt(t)
local setTtl = (t - now) + 2 * windowMs + math.max(senderGap, batchGap)
redis.call('ZADD', senderSlots, t, member)
redis.call('PEXPIRE', senderSlots, setTtl)
redis.call('ZADD', batchSlots, t, member)
redis.call('PEXPIRE', batchSlots, setTtl)
if ordered then
  local last = redis.call('GET', batchLastKey)
  if not last or tonumber(last) < t then redis.call('SET', batchLastKey, fmt(t), 'PX', setTtl) end
end

local filled = 0
if senderCount == senderLimit then filled = 1 end
local value = fmt(t) .. '|' .. fmt(w) .. '|' .. filled .. '|' .. reason
redis.call('SET', bindingKey, value, 'PX', (t - now) + grace)
return {'reserved', value, fmt(now)}
`;

const RELEASE_LUA = `
local prefix, emailId, senderId, batchId, expected, mode = ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5], ARGV[6]
local bindingKey = prefix .. 'res:' .. emailId
local value = redis.call('GET', bindingKey)
if not value then return 0 end
local slot = string.match(value, '^([^|]+)')
if expected ~= '' and expected ~= slot then return 0 end
redis.call('DEL', bindingKey)
if mode == 'retry' then
  -- Only this email's own entry for this exact slot is removed.
  local member = emailId .. ':' .. slot
  redis.call('ZREM', prefix .. 'sender:' .. senderId .. ':slots', member)
  redis.call('ZREM', prefix .. 'batch:' .. batchId .. ':slots', member)
end
return 1
`;

export type DeferralReason = 'none' | 'batch_order' | 'sender_limit' | 'batch_limit' | 'global_limit' | 'sender_gap' | 'batch_gap';

export interface ReservationRequest {
  emailId: string;
  senderId: string;
  batchId: string;
  /** The email may not be sent before this time (its planned or retry time). */
  earliestMs: number;
  senderLimit: number;
  batchLimit: number;
  senderGapMs: number;
  batchGapMs: number;
  /** First reservation of a batch email: keep batch order. Retries are not re-queued behind the batch. */
  ordered: boolean;
  /** Fixed clock for tests; production uses Redis server time. */
  nowMs?: number;
}

export interface Reservation {
  /** 'existing' = this email already held a reservation (idempotent repeat). */
  status: 'reserved' | 'existing';
  slotMs: number;
  windowStartMs: number;
  /** This reservation was the one that filled the sender's limit for its window. */
  senderLimitReached: boolean;
  /** The last constraint that moved the slot later than requested (the one that decided it). */
  reason: DeferralReason;
  /** The limiter's clock at reservation time. Compare `slotMs` with this, never with another clock. */
  nowMs: number;
}

/** Redis could not reserve a slot. The caller must not send; the email stays durable in PostgreSQL. */
export class RateLimiterError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RateLimiterError';
  }
}

export interface SendSlotLimiter {
  reserve(request: ReservationRequest): Promise<Reservation>;
  /**
   * Drops an email's reservation binding. `retry` also frees its spacing entries (D2: a temporary
   * failure's retry needs a new slot); `consume` keeps them, because the send really happened.
   * Window counters are never decremented. With `expectedSlotMs`, only that exact reservation is released.
   */
  release(target: { emailId: string; senderId: string; batchId: string }, options: { mode: 'retry' | 'consume'; expectedSlotMs?: number }): Promise<boolean>;
}

export interface SendSlotLimiterOptions {
  windowMs: number;
  /** 0 = no global cap. */
  maxGlobalPerWindow: number;
  keyPrefix?: string;
  /** How long a binding outlives its slot, so a delayed job can still pick it up. */
  bindingGraceMs?: number;
}

export const DEFAULT_RATE_LIMIT_PREFIX = 'reachinbox:rl:';

type ScriptClient = Redis & {
  reserveSendSlot(...args: string[]): Promise<[string, string, string]>;
  releaseSendSlot(...args: string[]): Promise<number>;
};

function parseBinding(status: 'reserved' | 'existing', value: string, nowMs: number): Reservation {
  const [slot, window, filled, reason] = value.split('|');
  return {
    nowMs,
    status,
    slotMs: Number(slot),
    windowStartMs: Number(window),
    senderLimitReached: filled === '1',
    reason: (reason ?? 'none') as DeferralReason,
  };
}

export function createSendSlotLimiter(redis: Redis, options: SendSlotLimiterOptions): SendSlotLimiter {
  const prefix = options.keyPrefix ?? DEFAULT_RATE_LIMIT_PREFIX;
  const grace = options.bindingGraceMs ?? 5 * 60_000;
  const client = redis as ScriptClient;
  if (typeof client.reserveSendSlot !== 'function') {
    redis.defineCommand('reserveSendSlot', { numberOfKeys: 0, lua: RESERVE_LUA });
    redis.defineCommand('releaseSendSlot', { numberOfKeys: 0, lua: RELEASE_LUA });
  }

  return {
    async reserve(request) {
      let result: [string, string, string];
      try {
        result = await client.reserveSendSlot(
          prefix,
          request.emailId,
          request.senderId,
          request.batchId,
          request.nowMs === undefined ? '' : String(Math.round(request.nowMs)),
          String(Math.round(request.earliestMs)),
          String(options.windowMs),
          String(request.senderLimit),
          String(request.batchLimit),
          String(options.maxGlobalPerWindow),
          String(request.senderGapMs),
          String(request.batchGapMs),
          String(grace),
          request.ordered ? '1' : '0',
        );
      } catch (err) {
        throw new RateLimiterError('Rate limiter unavailable', { cause: err });
      }
      const [status, value, limiterNow] = result;
      if (status !== 'reserved' && status !== 'existing') throw new RateLimiterError('No send slot found within the search bound');
      return parseBinding(status, value, Number(limiterNow));
    },

    async release(target, { mode, expectedSlotMs }) {
      try {
        const released = await client.releaseSendSlot(
          prefix,
          target.emailId,
          target.senderId,
          target.batchId,
          expectedSlotMs === undefined ? '' : String(Math.round(expectedSlotMs)),
          mode,
        );
        return released === 1;
      } catch (err) {
        throw new RateLimiterError('Rate limiter unavailable', { cause: err });
      }
    },
  };
}
