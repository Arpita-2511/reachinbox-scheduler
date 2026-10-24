import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { createBatchRequestSchema, MAX_RECIPIENTS_PER_BATCH, parseIdempotencyKey } from '../../src/domain/batch-request.js';

const NOW = Date.parse('2026-10-24T10:00:00.000Z');
const schema = createBatchRequestSchema(() => NOW);

const valid = {
  recipients: ['lead1@example.com', 'lead2@example.com'],
  subject: 'Quick question',
  body: 'Hi there',
  scheduledAt: '2026-10-24T10:05:00Z',
};

/** Returns the issue paths of a rejected input (e.g. "recipients.1"). */
function issuePaths(input: unknown): string[] {
  const result = schema.safeParse(input);
  assert.equal(result.success, false, 'expected validation to fail');
  return result.error!.issues.map((i) => i.path.join('.'));
}

describe('createBatchRequestSchema', () => {
  it('accepts a valid request and normalises it', () => {
    const parsed = schema.parse({ ...valid, recipients: ['  Lead1@Example.COM ', 'lead2@example.com'], subject: '  Hi  ' });
    assert.deepEqual(parsed.recipients, ['lead1@example.com', 'lead2@example.com']);
    assert.equal(parsed.subject, 'Hi');
    assert.equal(parsed.scheduledAt.toISOString(), '2026-10-24T10:05:00.000Z');
    assert.equal(parsed.senderId, undefined);
  });

  it('accepts timezone offsets and converts them to an absolute time', () => {
    const parsed = schema.parse({ ...valid, scheduledAt: '2026-10-24T15:35:00+05:30' });
    assert.equal(parsed.scheduledAt.toISOString(), '2026-10-24T10:05:00.000Z');
  });

  it('rejects invalid recipient addresses, pointing at each one', () => {
    assert.deepEqual(issuePaths({ ...valid, recipients: ['ok@example.com', 'not-an-email', 'also@bad'] }), [
      'recipients.1',
      'recipients.2',
    ]);
  });

  it('rejects duplicate recipients, case-insensitively', () => {
    const result = schema.safeParse({ ...valid, recipients: ['a@example.com', 'b@example.com', 'A@Example.com '] });
    assert.equal(result.success, false);
    assert.deepEqual(
      result.error!.issues.map((i) => [i.path.join('.'), i.message]),
      [['recipients.2', 'Duplicate recipient (same as position 0)']],
    );
  });

  it('rejects empty, missing or oversized recipient lists', () => {
    assert.deepEqual(issuePaths({ ...valid, recipients: [] }), ['recipients']);
    assert.deepEqual(issuePaths({ ...valid, recipients: undefined }), ['recipients']);
    const tooMany = Array.from({ length: MAX_RECIPIENTS_PER_BATCH + 1 }, (_, i) => `lead${i}@example.com`);
    assert.deepEqual(issuePaths({ ...valid, recipients: tooMany }), ['recipients']);
  });

  it('rejects empty or whitespace-only subject and body', () => {
    assert.deepEqual(issuePaths({ ...valid, subject: '   ', body: '' }), ['subject', 'body']);
  });

  it('rejects a multi-line subject (header injection)', () => {
    assert.deepEqual(issuePaths({ ...valid, subject: 'Hello\r\nBcc: victim@example.com' }), ['subject']);
  });

  it('rejects invalid dates and dates without a timezone', () => {
    for (const scheduledAt of ['tomorrow', '2026-13-01T10:00:00Z', '2026-10-24T10:05:00', '', 1729764300000]) {
      assert.deepEqual(issuePaths({ ...valid, scheduledAt }), ['scheduledAt'], `for ${String(scheduledAt)}`);
    }
  });

  it('rejects past times beyond the clock-skew tolerance, and times more than a year ahead', () => {
    assert.ok(schema.safeParse({ ...valid, scheduledAt: '2026-10-24T09:59:30Z' }).success, '30 s ago is "send now"');
    assert.deepEqual(issuePaths({ ...valid, scheduledAt: '2026-10-24T09:58:00Z' }), ['scheduledAt']);
    assert.deepEqual(issuePaths({ ...valid, scheduledAt: '2027-10-25T10:00:00Z' }), ['scheduledAt']);
  });

  it('accepts optional delayBetweenMs and hourlyLimit, and leaves them undefined when omitted', () => {
    const parsed = schema.parse({ ...valid, delayBetweenMs: 2500, hourlyLimit: 30 });
    assert.equal(parsed.delayBetweenMs, 2500);
    assert.equal(parsed.hourlyLimit, 30);
    const omitted = schema.parse(valid);
    assert.equal(omitted.delayBetweenMs, undefined);
    assert.equal(omitted.hourlyLimit, undefined);
    assert.equal(schema.parse({ ...valid, delayBetweenMs: 0 }).delayBetweenMs, 0);
  });

  it('rejects invalid delayBetweenMs and hourlyLimit values', () => {
    for (const delayBetweenMs of [-1, 1.5, '100', 3_600_001]) assert.deepEqual(issuePaths({ ...valid, delayBetweenMs }), ['delayBetweenMs']);
    for (const hourlyLimit of [0, -1, 2.5, '10', 100_001]) assert.deepEqual(issuePaths({ ...valid, hourlyLimit }), ['hourlyLimit']);
  });

  it('rejects a malformed senderId', () => {
    assert.deepEqual(issuePaths({ ...valid, senderId: 'sender-1' }), ['senderId']);
  });
});

describe('parseIdempotencyKey', () => {
  it('accepts absent and well-formed keys', () => {
    assert.equal(parseIdempotencyKey(undefined), undefined);
    assert.equal(parseIdempotencyKey('batch-2026-10-24:abc.1'), 'batch-2026-10-24:abc.1');
  });

  it('rejects malformed keys with a validation error', () => {
    for (const key of ['', 'has spaces', 'x'.repeat(256)]) {
      assert.throws(() => parseIdempotencyKey(key), (err: unknown) => err instanceof z.ZodError);
    }
  });
});
