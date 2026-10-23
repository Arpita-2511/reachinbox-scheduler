import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { createSecretBox } from '../../src/lib/crypto.js';

describe('createSecretBox', () => {
  const box = createSecretBox(randomBytes(32));

  it('round-trips plaintext, including non-ASCII characters', () => {
    for (const secret of ['smtp-password', 'xoxb-1234-abcd', 'pässwörd ✉️', '']) {
      assert.equal(box.decrypt(box.encrypt(secret)), secret);
    }
  });

  it('produces different ciphertext for the same input (random IV) and never contains the plaintext', () => {
    const a = Buffer.from(box.encrypt('same-secret'));
    const b = Buffer.from(box.encrypt('same-secret'));
    assert.notDeepEqual(a, b);
    assert.ok(!a.includes(Buffer.from('same-secret')));
  });

  it('detects tampering', () => {
    const payload = box.encrypt('important');
    payload[payload.length - 1]! ^= 0xff;
    assert.throws(() => box.decrypt(payload), /Unable to decrypt secret/);
  });

  it('fails with a different key', () => {
    const other = createSecretBox(randomBytes(32));
    assert.throws(() => other.decrypt(box.encrypt('secret')), /Unable to decrypt secret/);
  });

  it('rejects malformed payloads and wrong key sizes', () => {
    assert.throws(() => box.decrypt(new Uint8Array([1, 2, 3])), /unsupported format/);
    assert.throws(() => createSecretBox(randomBytes(16)), /exactly 32 bytes/);
  });
});
