import { KEY_BYTES } from './secret-box';
import { DestinationPolicy } from './webhook-destination';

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
  /** Pause before the dispatcher looks again when its last claim found fewer due deliveries than free slots. */
  pollIntervalMs: number;
  /** Deadline of one attempt, from connecting until the receiver's status line and headers arrive. */
  timeoutMs: number;
  /** Deliveries one worker has in flight at most; a slot is refilled as soon as its attempt finishes. */
  batchSize: number;
  /** Deliveries of one endpoint in flight at most, across all workers. */
  endpointConcurrency: number;
}

/** Injection token of the webhook dispatcher's settings. */
export const WEBHOOK_DELIVERY_CONFIG = Symbol('WEBHOOK_DELIVERY_CONFIG');

function intInRange(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(value >= min && value <= max)) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return value;
}

/**
 * The month close's settings: `BILLING_CLOSE_INTERVAL_MS` (pause between two checks) and
 * `BILLING_CLOSE_DELAY_MINUTES` (grace window after a month ends). The first check comes a few seconds after start,
 * so workers that restart often still close the month.
 */
export interface MonthCloseConfig {
  /** Pause between the start and the first check. */
  startDelayMs: number;
  /** Pause between two checks for a month to close. */
  intervalMs: number;
  /** How long after a month ends the worker waits before closing it. */
  delayMinutes: number;
}

export const MONTH_CLOSE_CONFIG = Symbol('MONTH_CLOSE_CONFIG');

export function loadMonthCloseConfig(env: NodeJS.ProcessEnv = process.env): MonthCloseConfig {
  return {
    startDelayMs: 5000,
    intervalMs: intInRange(env, 'BILLING_CLOSE_INTERVAL_MS', 300_000, 1000, 86_400_000),
    delayMinutes: intInRange(env, 'BILLING_CLOSE_DELAY_MINUTES', 60, 0, 10_080),
  };
}

/**
 * The webhook dispatcher's settings: `DISPATCH_INTERVAL_MS` (pause before looking again when nothing more was due),
 * `WEBHOOK_TIMEOUT_MS` (deadline of one attempt), `WEBHOOK_BATCH_SIZE` (deliveries one worker sends at once) and
 * `WEBHOOK_ENDPOINT_CONCURRENCY` (deliveries of one endpoint in flight across all workers). A delivery's lease lasts
 * 60 seconds, so the deadline is capped well below it.
 */
export function loadWebhookDeliveryConfig(env: NodeJS.ProcessEnv = process.env): WebhookDeliveryConfig {
  return {
    pollIntervalMs: intInRange(env, 'DISPATCH_INTERVAL_MS', 2000, 100, 3_600_000),
    timeoutMs: intInRange(env, 'WEBHOOK_TIMEOUT_MS', 10_000, 1000, 30_000),
    batchSize: intInRange(env, 'WEBHOOK_BATCH_SIZE', 20, 1, 100),
    endpointConcurrency: intInRange(env, 'WEBHOOK_ENDPOINT_CONCURRENCY', 5, 1, 100),
  };
}

function booleanFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  throw new Error(`${name} must be true or false`);
}

/**
 * Which webhook destinations are allowed: `WEBHOOK_ALLOW_HTTP` (plain http besides https) and
 * `WEBHOOK_ALLOW_PRIVATE_ADDRESSES` (loopback, private and other non-public addresses). Both are off in production;
 * development with a local receiver may turn them on. Each is `true` or `false`; unset means false.
 */
export function loadDestinationPolicy(env: NodeJS.ProcessEnv = process.env): DestinationPolicy {
  return {
    allowHttp: booleanFlag(env, 'WEBHOOK_ALLOW_HTTP'),
    allowPrivateAddresses: booleanFlag(env, 'WEBHOOK_ALLOW_PRIVATE_ADDRESSES'),
  };
}

export interface MetricsServerConfig {
  /** Port of a metrics server; 0 runs no server. */
  port: number;
}

/** Injection token of the worker's metrics server settings. */
export const WORKER_METRICS_CONFIG = Symbol('WORKER_METRICS_CONFIG');

/** The worker's metrics endpoint: `WORKER_METRICS_PORT` (0-65535, default 9464; 0 turns the server off). */
export function loadWorkerMetricsConfig(env: NodeJS.ProcessEnv = process.env): MetricsServerConfig {
  return { port: intInRange(env, 'WORKER_METRICS_PORT', 9464, 0, 65_535) };
}

/** Injection token of the API's metrics server settings. */
export const API_METRICS_CONFIG = Symbol('API_METRICS_CONFIG');

/** The API's metrics endpoint: `API_METRICS_PORT` (0-65535, default 9465; 0 turns the server off). */
export function loadApiMetricsConfig(env: NodeJS.ProcessEnv = process.env): MetricsServerConfig {
  return { port: intInRange(env, 'API_METRICS_PORT', 9465, 0, 65_535) };
}
