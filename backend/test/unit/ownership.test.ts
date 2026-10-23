import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AppError } from '../../src/lib/errors.js';
import { assertOwned } from '../../src/lib/ownership.js';

describe('assertOwned', () => {
  const record = { id: 'r1', userId: 'user-a' };

  it('returns the record for its owner', () => {
    assert.equal(assertOwned(record, 'user-a'), record);
  });

  it('throws 404 for another user and for a missing record', () => {
    for (const [value, user] of [
      [record, 'user-b'],
      [null, 'user-a'],
      [undefined, 'user-a'],
    ] as const) {
      assert.throws(
        () => assertOwned(value, user, 'Sender'),
        (err: unknown) => err instanceof AppError && err.status === 404 && err.message === 'Sender not found',
      );
    }
  });
});
