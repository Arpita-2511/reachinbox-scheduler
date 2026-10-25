import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseRecipients } from '../src/lib/recipients.ts';

describe('parseRecipients', () => {
  it('reads a CSV with a header row and extra columns', () => {
    const csv = 'name,email,company\nAda,ada@example.com,Acme\n"Bob, Jr.","bob@example.org",Beta\n';
    assert.deepEqual(parseRecipients(csv).emails, ['ada@example.com', 'bob@example.org']);
  });

  it('reads plain text with mixed separators, quoting and mailto links', () => {
    const text = 'a@example.com; b@example.com\tc@example.com\n<d@example.com> mailto:E@Example.com';
    assert.deepEqual(parseRecipients(text).emails, ['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com', 'e@example.com']);
  });

  it('drops duplicates case-insensitively and reports them', () => {
    const result = parseRecipients('x@example.com\nX@EXAMPLE.com\ny@example.com\nx@example.com');
    assert.deepEqual(result.emails, ['x@example.com', 'y@example.com']);
    assert.equal(result.duplicates, 2);
  });

  it('reports cells that look like broken addresses and ignores everything else', () => {
    const result = parseRecipients('email\nok@example.com\nbroken@\n@nobody.com\nno-at-sign\nuser@localhost');
    assert.deepEqual(result.emails, ['ok@example.com']);
    assert.deepEqual(result.invalid, ['broken@', '@nobody.com', 'user@localhost']);
  });

  it('returns nothing for an empty file', () => {
    assert.deepEqual(parseRecipients(''), { emails: [], duplicates: 0, invalid: [] });
  });
});
