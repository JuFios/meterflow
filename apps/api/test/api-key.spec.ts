import { createHash } from 'crypto';
import { API_KEY_PATTERN, generateApiKey, parseApiKey } from '../src/api-key';

const sha256 = (value: string) => createHash('sha256').update(value).digest();

describe('api key', () => {
  it('generates a key whose id and secret hash match its parts', () => {
    const generated = generateApiKey();
    const match = API_KEY_PATTERN.exec(generated.key);
    expect(match).not.toBeNull();
    expect(generated.id).toBe(match![1]);
    expect(generated.secretHash.equals(sha256(match![2]))).toBe(true);
    expect(generateApiKey().key).not.toBe(generated.key);
  });

  it('parses a generated key back to the same id and hash', () => {
    const generated = generateApiKey();
    const parsed = parseApiKey(generated.key);
    expect(parsed?.id).toBe(generated.id);
    expect(parsed?.secretHash.equals(generated.secretHash)).toBe(true);
  });

  it('maps a starter key to a legacy id and the hash of the whole string', () => {
    const parsed = parseApiKey('mk_acme_demo');
    const hex = createHash('sha256').update('mk_acme_demo').digest('hex');
    expect(parsed?.id).toBe(`legacy_${hex.slice(0, 16)}`);
    expect(parsed?.secretHash.equals(sha256('mk_acme_demo'))).toBe(true);
  });

  it.each([
    ['undefined', undefined],
    ['a number', 123],
    ['an array', ['a']],
    ['an empty string', ''],
    ['a string over 256 characters', 'x'.repeat(257)],
    ['a short id', `mf_${'a'.repeat(15)}_${'b'.repeat(64)}`],
    ['an uppercase id', `mf_${'A'.repeat(16)}_${'b'.repeat(64)}`],
    ['an uppercase secret', `mf_${'a'.repeat(16)}_${'B'.repeat(64)}`],
    ['a short secret', `mf_${'a'.repeat(16)}_${'b'.repeat(63)}`],
    ['a bare prefix', 'mf_'],
  ])('rejects %s', (_label, raw) => {
    expect(parseApiKey(raw)).toBeNull();
  });
});
