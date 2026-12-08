import { randomBytes } from 'crypto';
import { loadIngestLimits, loadTenantLimits, loadWebhookDeliveryConfig, loadWebhookSecretKey } from '../src/config';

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
  it('polls every two seconds by default', () => {
    expect(loadWebhookDeliveryConfig({})).toEqual({ pollIntervalMs: 2000 });
  });

  it('reads DISPATCH_INTERVAL_MS', () => {
    expect(loadWebhookDeliveryConfig({ DISPATCH_INTERVAL_MS: '500' })).toEqual({ pollIntervalMs: 500 });
  });

  it.each(['0', '99', 'abc', '3600001'])('rejects %s', (value) => {
    expect(() => loadWebhookDeliveryConfig({ DISPATCH_INTERVAL_MS: value })).toThrow('DISPATCH_INTERVAL_MS');
  });
});
