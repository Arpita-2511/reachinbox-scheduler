import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { snippet } from '../src/lib/format.ts';
import { parseRoute } from '../src/router.ts';

describe('parseRoute', () => {
  it('maps the app paths, including where the OAuth flows return', () => {
    assert.deepEqual(parseRoute('/'), { name: 'scheduled' });
    assert.deepEqual(parseRoute('/settings'), { name: 'scheduled' }, 'Slack OAuth returns to /settings');
    assert.deepEqual(parseRoute('/sent'), { name: 'sent' });
    assert.deepEqual(parseRoute('/compose'), { name: 'compose' });
    assert.deepEqual(parseRoute('/login'), { name: 'login' });
    assert.deepEqual(parseRoute('/emails/01a1703e-1ced-73c8-946d-8f4fdc0f7c09'), { name: 'email', id: '01a1703e-1ced-73c8-946d-8f4fdc0f7c09' });
  });

  it('does not treat a malformed email id as a detail page', () => {
    assert.deepEqual(parseRoute('/emails/not-an-id'), { name: 'scheduled' });
  });
});

describe('snippet', () => {
  it('collapses whitespace into one line and truncates long bodies', () => {
    assert.equal(snippet('Hi John,\n\n  just following   up.'), 'Hi John, just following up.');
    assert.equal(snippet('x'.repeat(200), 10), `${'x'.repeat(9)}…`);
  });
});
