import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { errors } from '@elastic/elasticsearch';
import { SearchUnavailableError, buildEmailSearch, isSearchUnavailable, toEmailDocument } from '../../src/search/email-index.js';

describe('buildEmailSearch', () => {
  it('always filters by the user, and by status only when asked', () => {
    const plain = buildEmailSearch({ userId: 'u1', query: 'hello', from: 0, size: 20 });
    assert.deepEqual((plain.query as { bool: { filter: unknown[] } }).bool.filter, [{ term: { userId: 'u1' } }]);
    const filtered = buildEmailSearch({ userId: 'u1', query: 'hello', statuses: ['SENT', 'FAILED'], from: 20, size: 20 });
    assert.deepEqual((filtered.query as { bool: { filter: unknown[] } }).bool.filter, [{ term: { userId: 'u1' } }, { terms: { status: ['SENT', 'FAILED'] } }]);
    assert.deepEqual([filtered.from, filtered.size, filtered._source], [20, 20, false], 'ids only: rows come from PostgreSQL');
  });
});

describe('toEmailDocument', () => {
  it('copies the batch subject and body and serialises dates', () => {
    const at = new Date('2026-10-25T10:00:00.000Z');
    const doc = toEmailDocument({
      id: 'e1', userId: 'u1', batchId: 'b1', senderId: 's1', toEmail: 'a@example.com', status: 'SENT',
      scheduledAt: at, nextAttemptAt: null, sentAt: at, createdAt: at, updatedAt: at, batch: { subject: 'Hi', body: 'Text' },
    });
    assert.deepEqual(doc, {
      userId: 'u1', batchId: 'b1', senderId: 's1', toEmail: 'a@example.com', subject: 'Hi', body: 'Text', status: 'SENT',
      scheduledAt: at.toISOString(), nextAttemptAt: null, sentAt: at.toISOString(), createdAt: at.toISOString(), updatedAt: at.toISOString(),
    });
  });
});

describe('isSearchUnavailable', () => {
  it('treats connection failures, timeouts and overload as outages, but not bad requests', () => {
    assert.equal(isSearchUnavailable(new errors.ConnectionError('refused')), true);
    assert.equal(isSearchUnavailable(new errors.TimeoutError('slow')), true);
    assert.equal(isSearchUnavailable(new SearchUnavailableError('rejected')), true);
    assert.equal(isSearchUnavailable(new Error('bug')), false);
  });
});
