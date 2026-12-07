import { KEY_BYTES } from './secret-box';

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * The key that encrypts webhook secrets at rest: `WEBHOOK_SECRET_KEY`, base64 of 32 random bytes
 * (`openssl rand -base64 32`). Errors never contain the value.
 */
export function loadWebhookSecretKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const raw = env.WEBHOOK_SECRET_KEY?.trim();
  if (!raw) throw new Error('WEBHOOK_SECRET_KEY is not set');
  if (raw.length % 4 !== 0 || !BASE64.test(raw)) throw new Error('WEBHOOK_SECRET_KEY must be base64');
  const key = Buffer.from(raw, 'base64');
  if (key.length !== KEY_BYTES) throw new Error(`WEBHOOK_SECRET_KEY must decode to ${KEY_BYTES} bytes`);
  return key;
}

/** Injection token of the key that encrypts webhook secrets at rest. */
export const WEBHOOK_SECRET_KEY = Symbol('WEBHOOK_SECRET_KEY');
