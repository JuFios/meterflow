import { randomBytes } from 'crypto';
import {
  loadApiMetricsConfig,
  loadDestinationPolicy,
  loadIngestLimits,
  loadTenantLimits,
  loadWebhookDeliveryConfig,
  loadWebhookSecretKey,
  loadWorkerMetricsConfig,
} from '../src/config';

describe('loadWebhookSecretKey', () => {
  it('decodes a base64 key of 32 bytes', () => {
    const raw = randomBytes(32);
    const key = loadWebhookSecretKey({ WEBHOOK_SECRET_KEY: raw.toString('base64') });
    expect(key).toHaveLength(32);
    expect(key.equals(raw)).toBe(true);
  });

  const bad: Array<[string, string | undefined]> = [
    ['missing', undefined],
    ['empty', ''],
    ['not base64', 'not base64!'],
    ['31 bytes', randomBytes(31).toString('base64')],
    ['33 bytes', randomBytes(33).toString('base64')],
  ];
  it.each(bad)('rejects a key that is %s without echoing it', (_name, value) => {
    let message = '';
    try {
      loadWebhookSecretKey({ WEBHOOK_SECRET_KEY: value });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('WEBHOOK_SECRET_KEY');
    if (value) expect(message).not.toContain(value);
  });
});

describe('rate limit settings', () => {
  it('uses defaults', () => {
    expect(loadIngestLimits({})).toEqual({ ratePerSecond: 2000, burst: 10000 });
    expect(loadTenantLimits({})).toEqual({ ratePerSecond: 50, burst: 100 });
  });

  it('reads custom values', () => {
    const ingest = loadIngestLimits({ INGEST_RATE_PER_SECOND: '5', INGEST_BURST: '1000' });
    expect(ingest).toEqual({ ratePerSecond: 5, burst: 1000 });
    const tenant = loadTenantLimits({ TENANT_RATE_PER_SECOND: '7', TENANT_BURST: '9' });
    expect(tenant).toEqual({ ratePerSecond: 7, burst: 9 });
  });

  const bad: Array<[string, string]> = [
    ['0', 'INGEST_RATE_PER_SECOND'],
    ['-1', 'INGEST_RATE_PER_SECOND'],
    ['1.5', 'INGEST_RATE_PER_SECOND'],
    ['abc', 'INGEST_RATE_PER_SECOND'],
    ['1000001', 'INGEST_RATE_PER_SECOND'],
    ['999', 'INGEST_BURST'],
    ['0', 'TENANT_RATE_PER_SECOND'],
    ['-1', 'TENANT_BURST'],
    ['1.5', 'TENANT_BURST'],
    ['abc', 'TENANT_RATE_PER_SECOND'],
  ];
  it.each(bad)('rejects %s for %s', (value, name) => {
    const env = { [name]: value };
    const load = name.startsWith('INGEST') ? loadIngestLimits : loadTenantLimits;
    expect(() => load(env)).toThrow(name);
  });
});

describe('loadWebhookDeliveryConfig', () => {
  it('uses the defaults', () => {
    expect(loadWebhookDeliveryConfig({})).toEqual({
      pollIntervalMs: 2000,
      timeoutMs: 10000,
      batchSize: 20,
      endpointConcurrency: 5,
    });
  });

  it('reads DISPATCH_INTERVAL_MS', () => {
    expect(loadWebhookDeliveryConfig({ DISPATCH_INTERVAL_MS: '500' })).toEqual({
      pollIntervalMs: 500,
      timeoutMs: 10000,
      batchSize: 20,
      endpointConcurrency: 5,
    });
  });

  it('reads WEBHOOK_TIMEOUT_MS and WEBHOOK_BATCH_SIZE', () => {
    expect(loadWebhookDeliveryConfig({ WEBHOOK_TIMEOUT_MS: '1000', WEBHOOK_BATCH_SIZE: '100' })).toEqual({
      pollIntervalMs: 2000,
      timeoutMs: 1000,
      batchSize: 100,
      endpointConcurrency: 5,
    });
  });

  it('reads WEBHOOK_ENDPOINT_CONCURRENCY', () => {
    expect(loadWebhookDeliveryConfig({ WEBHOOK_ENDPOINT_CONCURRENCY: '1' }).endpointConcurrency).toBe(1);
    expect(loadWebhookDeliveryConfig({ WEBHOOK_ENDPOINT_CONCURRENCY: '100' }).endpointConcurrency).toBe(100);
  });

  it.each(['0', '101', '2.5'])('rejects WEBHOOK_ENDPOINT_CONCURRENCY %s', (value) => {
    expect(() => loadWebhookDeliveryConfig({ WEBHOOK_ENDPOINT_CONCURRENCY: value })).toThrow(
      'WEBHOOK_ENDPOINT_CONCURRENCY',
    );
  });

  it.each(['0', '99', 'abc', '3600001'])('rejects DISPATCH_INTERVAL_MS %s', (value) => {
    expect(() => loadWebhookDeliveryConfig({ DISPATCH_INTERVAL_MS: value })).toThrow('DISPATCH_INTERVAL_MS');
  });

  it.each(['999', '30001', 'abc'])('rejects WEBHOOK_TIMEOUT_MS %s', (value) => {
    expect(() => loadWebhookDeliveryConfig({ WEBHOOK_TIMEOUT_MS: value })).toThrow('WEBHOOK_TIMEOUT_MS');
  });

  it.each(['0', '101', '2.5'])('rejects WEBHOOK_BATCH_SIZE %s', (value) => {
    expect(() => loadWebhookDeliveryConfig({ WEBHOOK_BATCH_SIZE: value })).toThrow('WEBHOOK_BATCH_SIZE');
  });
});

describe('loadDestinationPolicy', () => {
  it('forbids plain http and private addresses by default', () => {
    expect(loadDestinationPolicy({})).toEqual({ allowHttp: false, allowPrivateAddresses: false });
    expect(loadDestinationPolicy({ WEBHOOK_ALLOW_HTTP: '', WEBHOOK_ALLOW_PRIVATE_ADDRESSES: '' })).toEqual({
      allowHttp: false,
      allowPrivateAddresses: false,
    });
  });

  it('reads true and false, ignoring surrounding spaces', () => {
    expect(loadDestinationPolicy({ WEBHOOK_ALLOW_HTTP: 'true', WEBHOOK_ALLOW_PRIVATE_ADDRESSES: ' false ' })).toEqual({
      allowHttp: true,
      allowPrivateAddresses: false,
    });
    expect(loadDestinationPolicy({ WEBHOOK_ALLOW_HTTP: ' false ', WEBHOOK_ALLOW_PRIVATE_ADDRESSES: 'true' })).toEqual({
      allowHttp: false,
      allowPrivateAddresses: true,
    });
  });

  it.each(['1', 'yes', 'TRUE'])('rejects WEBHOOK_ALLOW_HTTP %s', (value) => {
    expect(() => loadDestinationPolicy({ WEBHOOK_ALLOW_HTTP: value })).toThrow('WEBHOOK_ALLOW_HTTP');
  });

  it.each(['1', 'yes', 'TRUE'])('rejects WEBHOOK_ALLOW_PRIVATE_ADDRESSES %s', (value) => {
    expect(() => loadDestinationPolicy({ WEBHOOK_ALLOW_PRIVATE_ADDRESSES: value })).toThrow(
      'WEBHOOK_ALLOW_PRIVATE_ADDRESSES',
    );
  });
});

describe('loadWorkerMetricsConfig', () => {
  it('defaults to port 9464', () => {
    expect(loadWorkerMetricsConfig({})).toEqual({ port: 9464 });
  });

  it('reads the port and accepts 0, which turns the server off', () => {
    expect(loadWorkerMetricsConfig({ WORKER_METRICS_PORT: '9100' })).toEqual({ port: 9100 });
    expect(loadWorkerMetricsConfig({ WORKER_METRICS_PORT: '0' })).toEqual({ port: 0 });
  });

  it.each(['abc', '70000', '-1', '1.5'])('rejects %s', (value) => {
    expect(() => loadWorkerMetricsConfig({ WORKER_METRICS_PORT: value })).toThrow('WORKER_METRICS_PORT');
  });
});

describe('loadApiMetricsConfig', () => {
  it('defaults to port 9465', () => {
    expect(loadApiMetricsConfig({})).toEqual({ port: 9465 });
  });

  it('reads the port and accepts 0, which turns the server off', () => {
    expect(loadApiMetricsConfig({ API_METRICS_PORT: '9100' })).toEqual({ port: 9100 });
    expect(loadApiMetricsConfig({ API_METRICS_PORT: '0' })).toEqual({ port: 0 });
  });

  it.each(['abc', '70000', '-1', '1.5'])('rejects %s', (value) => {
    expect(() => loadApiMetricsConfig({ API_METRICS_PORT: value })).toThrow('API_METRICS_PORT');
  });
});
