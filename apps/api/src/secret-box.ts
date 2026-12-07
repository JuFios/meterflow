import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

/** A secret encrypted with AES-256-GCM. */
export interface SealedSecret {
  ciphertext: Buffer;
  nonce: Buffer;
  tag: Buffer;
}

const ALGORITHM = 'aes-256-gcm';
export const KEY_BYTES = 32;
export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;

function assertKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) throw new Error(`encryption key must be ${KEY_BYTES} bytes`);
}

/**
 * Encrypts `plaintext` with a fresh random nonce. `aad` is authenticated but not stored: the same value must be
 * given to `openSecret`, so a ciphertext copied to another row (another tenant or endpoint) cannot be opened.
 */
export function sealSecret(plaintext: string, key: Buffer, aad: string): SealedSecret {
  assertKey(key);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { ciphertext, nonce, tag: cipher.getAuthTag() };
}

/** Decrypts a sealed secret; throws if the key, the AAD or any stored byte is not what was sealed. */
export function openSecret(sealed: SealedSecret, key: Buffer, aad: string): string {
  assertKey(key);
  if (sealed.nonce.length !== NONCE_BYTES || sealed.tag.length !== TAG_BYTES) throw new Error('malformed sealed secret');
  const decipher = createDecipheriv(ALGORITHM, key, sealed.nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(sealed.tag);
  return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString('utf8');
}

/** Binds a webhook secret's ciphertext to its tenant and endpoint. */
export const webhookSecretAad = (tenantId: string, endpointId: string): string =>
  `webhook-secret:${tenantId}:${endpointId}`;
