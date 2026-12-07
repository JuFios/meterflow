import { randomBytes } from 'crypto';
import { openSecret, sealSecret, webhookSecretAad } from '../src/secret-box';

describe('secret box', () => {
  const key = randomBytes(32);
  const aad = webhookSecretAad('t1', '7');

  it('round-trips a secret', () => {
    expect(openSecret(sealSecret('whsec_abc', key, aad), key, aad)).toBe('whsec_abc');
  });

  it('seals the same plaintext differently each time', () => {
    const a = sealSecret('same', key, aad);
    const b = sealSecret('same', key, aad);
    expect(a.nonce.equals(b.nonce)).toBe(false);
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
  });

  const flip = (b: Buffer) => {
    const c = Buffer.from(b);
    c[0] ^= 1;
    return c;
  };

  it('rejects tampered ciphertext, tag and nonce', () => {
    const s = sealSecret('secret', key, aad);
    expect(() => openSecret({ ...s, ciphertext: flip(s.ciphertext) }, key, aad)).toThrow();
    expect(() => openSecret({ ...s, tag: flip(s.tag) }, key, aad)).toThrow();
    expect(() => openSecret({ ...s, nonce: flip(s.nonce) }, key, aad)).toThrow();
  });

  it('rejects a different AAD or key', () => {
    const s = sealSecret('secret', key, aad);
    expect(() => openSecret(s, key, webhookSecretAad('t1', '8'))).toThrow();
    expect(() => openSecret(s, randomBytes(32), aad)).toThrow();
  });

  it('rejects a key of the wrong length', () => {
    expect(() => sealSecret('x', randomBytes(31), aad)).toThrow();
    expect(() => sealSecret('x', randomBytes(33), aad)).toThrow();
  });
});
