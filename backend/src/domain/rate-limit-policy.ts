import type { RateLimitConfig } from '../config/env.js';

type Config = Pick<RateLimitConfig, 'minDelayBetweenEmailsMs' | 'maxPerSenderPerWindow'>;

/** A sender's limit per window: the configured maximum, lowered by the sender's own `hourly_limit`. */
export function senderWindowLimit(senderHourlyLimit: number | null, config: Config): number {
  return senderHourlyLimit && senderHourlyLimit > 0
    ? Math.min(senderHourlyLimit, config.maxPerSenderPerWindow)
    : config.maxPerSenderPerWindow;
}

/** Gap between consecutive emails of one batch: never below the sender-wide minimum (D3). */
export function effectiveBatchDelay(requestedMs: number | undefined, config: Config): number {
  return Math.max(config.minDelayBetweenEmailsMs, requestedMs ?? 0);
}

/**
 * Limits that apply to one stored batch. Batches created before Phase 5 stored 0 for both values
 * ("not configured"); they get the sender's limit and the sender-wide minimum gap.
 */
export function batchRateSettings(
  batch: { delayBetweenMs: number; hourlyLimit: number },
  senderLimit: number,
  config: Config,
): { gapMs: number; limit: number } {
  return {
    gapMs: effectiveBatchDelay(batch.delayBetweenMs, config),
    limit: batch.hourlyLimit > 0 ? Math.min(batch.hourlyLimit, senderLimit) : senderLimit,
  };
}
