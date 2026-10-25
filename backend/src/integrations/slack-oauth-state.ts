import { randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';

const PREFIX = 'reachinbox:slack-oauth-state:';
const TTL_SECONDS = 10 * 60;
const STATE_FORMAT = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url

/**
 * Server-side OAuth `state` for "Connect Slack". Slack's callback arrives on the public (ngrok)
 * host, where the browser does not send the app's session cookie, so the state itself carries the
 * binding: 256 random bits, stored in Redis for 10 minutes, tied to the user who started the
 * flow, and consumed atomically on first use (GETDEL), so it cannot be replayed.
 */
export interface SlackStateStore {
  issue(userId: string): Promise<string>;
  /** Returns the user the state was issued to, or null if unknown, expired, used or malformed. */
  consume(state: string): Promise<string | null>;
}

export function createRedisSlackStateStore(redis: Redis): SlackStateStore {
  return {
    async issue(userId) {
      const state = randomBytes(32).toString('base64url');
      await redis.set(PREFIX + state, userId, 'EX', TTL_SECONDS);
      return state;
    },
    async consume(state) {
      if (!STATE_FORMAT.test(state)) return null;
      return redis.getdel(PREFIX + state);
    },
  };
}
