import { createHmac, timingSafeEqual } from 'crypto';

const SIGNATURE_PATTERN = /^[0-9a-f]{64}$/i;

function hmacHex(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

/** Constant-time comparison of a received hex signature with the expected one. */
function signatureMatches(expectedHex: string, received: string): boolean {
  // Buffer.from(x, 'hex') silently stops at the first non-hex character, so check the format first.
  if (typeof received !== 'string' || !SIGNATURE_PATTERN.test(received)) return false;
  return timingSafeEqual(Buffer.from(expectedHex, 'hex'), Buffer.from(received, 'hex'));
}

/**
 * Hex HMAC-SHA256 of the body alone, the starter's scheme.
 * @deprecated It carries no timestamp, so a captured request can be replayed forever; use `signWebhook`.
 */
export function sign(secret: string, body: string): string {
  return hmacHex(secret, body);
}

/** @deprecated Verifies the starter's scheme; use `verifyWebhook`. */
export function verify(secret: string, body: string, signature: string): boolean {
  return signatureMatches(sign(secret, body), signature);
}

/** How far the signature timestamp may be from the receiver's clock, in either direction. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export type SignatureCheck =
  | { ok: true }
  | { ok: false; reason: 'malformed' | 'outside_tolerance' | 'no_match' };

function assertUnixSeconds(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer number of seconds, got ${value}`);
  }
}

function assertSecrets(secrets: readonly string[]): void {
  if (secrets.length === 0) throw new RangeError('at least one secret is required');
  // An empty key makes the signature computable by anyone.
  if (secrets.some((secret) => typeof secret !== 'string' || secret === '')) {
    throw new RangeError('webhook secrets must be non-empty strings');
  }
}

/**
 * Signature header value `t=<unix seconds>,v1=<hex>[,v1=<hex>...]`: one HMAC-SHA256 of `${t}.${body}`
 * per secret, so that during a secret rotation receivers holding either secret can verify it.
 */
export function signWebhook(body: string, secrets: readonly string[], timestamp: number): string {
  assertUnixSeconds(timestamp, 'timestamp');
  assertSecrets(secrets);
  const payload = `${timestamp}.${body}`;
  return [`t=${timestamp}`, ...secrets.map((secret) => `v1=${hmacHex(secret, payload)}`)].join(',');
}

/**
 * Verifies a header made by signWebhook. The timestamp must be within `toleranceSeconds` of `now`
 * (both directions), which bounds how long a captured request can be replayed; any `v1` signature
 * made with any of `secrets` is accepted. Unknown schemes (e.g. `v0=`) are ignored.
 */
export function verifyWebhook(
  header: string,
  body: string,
  secrets: readonly string[],
  now: number,
  toleranceSeconds: number = SIGNATURE_TOLERANCE_SECONDS,
): SignatureCheck {
  assertUnixSeconds(now, 'now');
  assertUnixSeconds(toleranceSeconds, 'toleranceSeconds');
  assertSecrets(secrets);
  if (typeof header !== 'string' || header === '') return { ok: false, reason: 'malformed' };

  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) return { ok: false, reason: 'malformed' };
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);
    if (key === 't') {
      if (timestamp !== undefined || !/^\d{1,15}$/.test(value)) return { ok: false, reason: 'malformed' };
      timestamp = Number(value);
    } else if (key === 'v1') {
      signatures.push(value);
    }
  }
  if (timestamp === undefined || signatures.length === 0) return { ok: false, reason: 'malformed' };
  if (Math.abs(now - timestamp) > toleranceSeconds) return { ok: false, reason: 'outside_tolerance' };

  const payload = `${timestamp}.${body}`;
  for (const secret of secrets) {
    const expected = hmacHex(secret, payload);
    if (signatures.some((received) => signatureMatches(expected, received))) return { ok: true };
  }
  return { ok: false, reason: 'no_match' };
}
