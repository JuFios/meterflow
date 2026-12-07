import { createHmac, timingSafeEqual } from 'crypto';

const SIGNATURE_PATTERN = /^[0-9a-f]{64}$/i;

export function sign(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

export function verify(secret: string, body: string, signature: string): boolean {
  // Buffer.from(x, 'hex') silently stops at the first non-hex character, so check the format first.
  if (typeof signature !== 'string' || !SIGNATURE_PATTERN.test(signature)) return false;
  const expected = Buffer.from(sign(secret, body), 'hex');
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}
