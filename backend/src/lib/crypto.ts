import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// Payload layout: [version (1 byte)][IV (12 bytes)][auth tag (16 bytes)][ciphertext]
const VERSION = 1;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const HEADER_LENGTH = 1 + IV_LENGTH + TAG_LENGTH;

/** Encrypts secrets (SMTP passwords, Slack tokens) for storage with AES-256-GCM. */
export interface SecretBox {
  encrypt(plaintext: string): Uint8Array<ArrayBuffer>;
  decrypt(payload: Uint8Array): string;
}

export function createSecretBox(key: Buffer): SecretBox {
  if (key.length !== 32) throw new Error('Encryption key must be exactly 32 bytes');

  return {
    encrypt(plaintext) {
      const iv = randomBytes(IV_LENGTH);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return new Uint8Array(Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), ciphertext]));
    },

    decrypt(payload) {
      const data = Buffer.from(payload);
      if (data.length < HEADER_LENGTH || data[0] !== VERSION) {
        throw new Error('Unable to decrypt secret: unsupported format');
      }
      const iv = data.subarray(1, 1 + IV_LENGTH);
      const tag = data.subarray(1 + IV_LENGTH, HEADER_LENGTH);
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(data.subarray(HEADER_LENGTH)), decipher.final()]).toString('utf8');
      } catch {
        // Wrong key or tampered data. Deliberately vague: never include payload details.
        throw new Error('Unable to decrypt secret');
      }
    },
  };
}
