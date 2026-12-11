import { Db } from '../../src/db';
import { OpsController } from '../../src/ops.controller';
import { DEMO, DEMO_KEYS, seedDemo } from '../../src/seed';
import { get, onFreePort } from './support/net';
import { TestApi, startTestApi } from './support/http';
import { TestDatabase, createTestDatabase } from './support/test-db';

describe('readiness and metrics', () => {
  let db: TestDatabase;
  let api: TestApi;
  let metricsPort: number;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    ({ port: metricsPort, value: api } = await onFreePort((port) => startTestApi(db, { metricsPort: port })));
  });

  afterEach(async () => {
    await api.close();
    await db.drop();
  });

  it('answers /ready when the database answers', async () => {
    const res = await api.request('GET', '/ready');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready' });
  });

  it('answers 503 on /ready when the database does not answer', async () => {
    jest.spyOn(api.get(Db), 'ping').mockRejectedValue(new Error('down'));

    const res = await api.request('GET', '/ready');

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'not_ready' });
  });

  it('answers 503 on /ready once shutdown has started', async () => {
    api.get(OpsController).onModuleDestroy();

    const res = await api.request('GET', '/ready');

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'not_ready' });
  });

  async function traffic(): Promise<void> {
    const events = [
      {
        idempotencyKey: 'ops-1',
        customerId: DEMO.acmeCustomer,
        meter: 'api_calls',
        quantity: '5',
        occurredAt: '2026-11-02T10:00:00Z',
      },
      { idempotencyKey: 'ops-2', customerId: 'not-a-uuid', meter: 'api_calls', quantity: '5', occurredAt: '2026-11-02T10:00:00Z' },
    ];
    const ingested = await api.request('POST', '/v1/events', { key: DEMO_KEYS.acme, body: { events } });
    expect(ingested.status).toBe(200);
    const big = await api.request('POST', '/v1/events', {
      key: DEMO_KEYS.acme,
      body: { events: [{ pad: 'x'.repeat(1_100_000) }] },
    });
    expect(big.status).toBe(413);
    const bad = await api.request('POST', '/v1/events', { key: DEMO_KEYS.acme, body: { events: 'x' } });
    expect(bad.status).toBe(400);
    await api.request('GET', '/v1/invoices/123', { key: DEMO_KEYS.acme });
    const run = await api.request('POST', '/v1/invoices/run', { key: DEMO_KEYS.acme, body: { month: '2026-11' } });
    expect(run.status).toBe(201);
  }

  it('exposes ingestion, refusal, request and billing metrics', async () => {
    await traffic();

    const res = await get(metricsPort, '/metrics');

    expect(res.status).toBe(200);
    expect(res.type).toMatch(/^text\/plain/);
    expect(res.body).toContain('meterflow_events_total{result="accepted"} 1');
    expect(res.body).toContain('meterflow_events_total{result="rejected"} 1');
    expect(res.body).toContain('meterflow_events_rejected_total{reason="invalid_customer_id"} 1');
    expect(res.body).toContain('meterflow_event_batches_refused_total{reason="body_too_large"} 1');
    expect(res.body).toContain('meterflow_event_batches_refused_total{reason="invalid_request"} 1');
    expect(res.body).toContain(
      'meterflow_http_request_duration_seconds_count{method="GET",route="/v1/invoices/:id",status_class="4xx"} 1',
    );
    expect(res.body).toContain('meterflow_billing_run_duration_seconds_count{trigger="api",outcome="ok"} 1');
    expect(res.body).toMatch(/^meterflow_api_process_/m);
  });

  it('does not serve metrics on the API port', async () => {
    const res = await api.request('GET', '/metrics');

    expect(res.status).toBe(404);
    expect(res.text).not.toContain('meterflow_');
  });

  it('never puts tenant ids or keys in /metrics', async () => {
    await traffic();

    const res = await get(metricsPort, '/metrics');

    for (const secret of [DEMO.acme, DEMO.globex, ...Object.values(DEMO_KEYS), '/v1/invoices/123']) {
      expect(res.body).not.toContain(secret);
    }
    expect(res.body).not.toContain('DEMO.acme');
  });
});
