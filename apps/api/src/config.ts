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

export interface RateLimit {
  ratePerSecond: number;
  burst: number;
}

/** Injection tokens of the per-tenant limiters (events per second, requests per second). */
export const INGEST_LIMITER = Symbol('INGEST_LIMITER');
export const TENANT_LIMITER = Symbol('TENANT_LIMITER');

const MAX_LIMIT = 1_000_000;
/** The largest batch the API accepts; the events burst must let one pass. */
const MIN_INGEST_BURST = 1000;

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a positive integer`);
  const value = Number(raw);
  if (value < 1 || value > MAX_LIMIT) throw new Error(`${name} must be between 1 and ${MAX_LIMIT}`);
  return value;
}

/** Events per second a tenant may ingest on one API instance: `INGEST_RATE_PER_SECOND`, `INGEST_BURST`. */
export function loadIngestLimits(env: NodeJS.ProcessEnv = process.env): RateLimit {
  const ratePerSecond = positiveInt(env, 'INGEST_RATE_PER_SECOND', 2000);
  const burst = positiveInt(env, 'INGEST_BURST', 10000);
  if (burst < MIN_INGEST_BURST) throw new Error(`INGEST_BURST must be at least ${MIN_INGEST_BURST}`);
  return { ratePerSecond, burst };
}

/** Requests per second a tenant may send to one API instance: `TENANT_RATE_PER_SECOND`, `TENANT_BURST`. */
export function loadTenantLimits(env: NodeJS.ProcessEnv = process.env): RateLimit {
  return {
    ratePerSecond: positiveInt(env, 'TENANT_RATE_PER_SECOND', 50),
    burst: positiveInt(env, 'TENANT_BURST', 100),
  };
}

export interface WebhookDeliveryConfig {
  pollIntervalMs: number;
}

/** Injection token of the webhook dispatcher's settings. */
export const WEBHOOK_DELIVERY_CONFIG = Symbol('WEBHOOK_DELIVERY_CONFIG');

const MIN_POLL_INTERVAL_MS = 100;
const MAX_POLL_INTERVAL_MS = 3_600_000;

/** How often the dispatcher looks for due deliveries: `DISPATCH_INTERVAL_MS`, milliseconds. */
export function loadWebhookDeliveryConfig(env: NodeJS.ProcessEnv = process.env): WebhookDeliveryConfig {
  const raw = env.DISPATCH_INTERVAL_MS?.trim();
  if (raw === undefined || raw === '') return { pollIntervalMs: 2000 };
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(value >= MIN_POLL_INTERVAL_MS && value <= MAX_POLL_INTERVAL_MS)) {
    throw new Error(`DISPATCH_INTERVAL_MS must be an integer between ${MIN_POLL_INTERVAL_MS} and ${MAX_POLL_INTERVAL_MS}`);
  }
  return { pollIntervalMs: value };
}
