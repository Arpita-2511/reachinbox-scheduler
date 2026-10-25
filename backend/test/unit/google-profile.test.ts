import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GoogleLoginRejected, mapGoogleProfile } from '../../src/auth/google.js';

const base = { id: 'sub-123', displayName: 'Ada Lovelace', emails: [], photos: [] };

describe('mapGoogleProfile', () => {
  it('maps the OpenID userinfo claims, preferring them over the generic profile fields', () => {
    const identity = mapGoogleProfile({
      ...base,
      _json: { sub: 'sub-123', email: ' Ada@Example.COM ', email_verified: true, name: 'Ada L.', picture: 'https://lh3.googleusercontent.com/a/photo' },
    });
    assert.deepEqual(identity, {
      sub: 'sub-123',
      email: 'ada@example.com',
      emailVerified: true,
      name: 'Ada Lovelace',
      avatarUrl: 'https://lh3.googleusercontent.com/a/photo',
    });
  });

  it('treats only an explicit boolean true as a verified email', () => {
    for (const claim of [false, 'true', 1, null, undefined]) {
      const identity = mapGoogleProfile({ ...base, _json: { sub: 's', email: 'a@example.com', email_verified: claim } });
      assert.equal(identity.emailVerified, false, `email_verified=${String(claim)}`);
    }
  });

  it('falls back to the passport profile fields and derives a name when none is given', () => {
    const identity = mapGoogleProfile({
      id: 'sub-9', displayName: '', emails: [{ value: 'Grace@Example.com', verified: true }], photos: [{ value: 'https://example.com/p.png' }],
    });
    assert.deepEqual(identity, { sub: 'sub-9', email: 'grace@example.com', emailVerified: true, name: 'grace', avatarUrl: 'https://example.com/p.png' });
    assert.equal(mapGoogleProfile({ id: 'x', displayName: '', emails: [], photos: [] }).name, 'Google user');
  });

  it('keeps only https avatar URLs', () => {
    assert.equal(mapGoogleProfile({ ...base, _json: { sub: 's', picture: 'http://example.com/p.png' } }).avatarUrl, null);
    assert.equal(mapGoogleProfile({ ...base, _json: { sub: 's', picture: 'javascript:alert(1)' } }).avatarUrl, null);
  });

  it('rejects a profile without a subject id', () => {
    assert.throws(() => mapGoogleProfile({ id: '', displayName: 'x', emails: [], photos: [] }), (e: unknown) => e instanceof GoogleLoginRejected && e.reason === 'missing_subject');
  });
});
