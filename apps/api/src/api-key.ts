import { createHash, randomBytes } from 'crypto';

export const API_KEY_PATTERN = /^mf_([0-9a-f]{16})_([0-9a-f]{64})$/;
export const API_KEY_ID_PATTERN = /^([0-9a-f]{16}|legacy_[0-9a-f]{16})$/;

const MAX_KEY_LENGTH = 256;

const sha256 = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

export function generateApiKey(): { id: string; key: string; secretHash: Buffer } {
  const id = randomBytes(8).toString('hex');
  const secret = randomBytes(32).toString('hex');
  return { id, key: `mf_${id}_${secret}`, secretHash: sha256(secret) };
}

/**
 * Splits a presented key into its public id and the hash to compare with the stored one.
 * Keys that do not start with `mf_` are starter keys: their id derives from the hash of the whole string.
 */
export function parseApiKey(raw: unknown): { id: string; secretHash: Buffer } | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_KEY_LENGTH) return null;
  if (raw.startsWith('mf_')) {
    const match = API_KEY_PATTERN.exec(raw);
    return match ? { id: match[1], secretHash: sha256(match[2]) } : null;
  }
  const hash = sha256(raw);
  return { id: `legacy_${hash.toString('hex').slice(0, 16)}`, secretHash: hash };
}
