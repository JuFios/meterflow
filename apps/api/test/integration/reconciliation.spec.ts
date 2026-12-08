import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

interface Row {
  customerId: string;
  kind: 'fees' | 'usage';
  planId: string | null;
  meter: string | null;
  segmentStart: string | null;
  segmentEnd: string | null;
  expectedQuantity: string | null;
  invoicedQuantity: string | null;
  expectedCents: string;
  invoicedCents: string;
  status: string;
}

interface Report {
  month: string;
  ok: boolean;
  rows: Row[];
  aggregates: {
    ok: boolean;
    mismatches: { customerId: string; meter: string; day: string; aggregate: string; raw: string }[];
  };
}

describe('reconciliation', () => {
  let db: TestDatabase;
  let api: TestApi;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    api = await startTestApi(db);
  });

  afterEach(async () => {
    await api.close();
    await db.drop();
  });

  async function ingest(customerId: string, idempotencyKey: string, quantity: string, occurredAt: string) {
    const res = await api.request('POST', '/v1/events', {
      key: DEMO_KEYS.acme,
      body: { events: [{ idempotencyKey, customerId, meter: 'api_calls', quantity, occurredAt }] },
    });
    expect(res.status).toBe(200);
    expect(res.body.accepted).toBe(1);
  }

  async function run(month: string) {
    const res = await api.request('POST', '/v1/invoices/run', { key: DEMO_KEYS.acme, body: { month } });
    expect(res.status).toBeLessThan(300);
    return res.body as { results: { customerId: string; invoiceId: number }[] };
  }

  async function reconcile(month = '2026-11'): Promise<Report> {
    const res = await api.request('GET', `/v1/reconciliation?month=${month}`, { key: DEMO_KEYS.acme });
    expect(res.status).toBe(200);
    return res.body as Report;
  }

  async function insertCustomer(): Promise<string> {
    const res = await api.request('POST', '/v1/customers', { key: DEMO_KEYS.acme, body: { name: 'Second' } });
    expect(res.status).toBeLessThan(300);
    return res.body.id as string;
  }

  async function subscribe(customerId: string, planId: string, startedAt: string) {
    await db.pool.query(
      'INSERT INTO subscriptions (tenant_id, customer_id, plan_id, started_at) VALUES ($1, $2, $3, $4)',
      [DEMO.acme, customerId, planId, startedAt],
    );
  }

  const rowsOf = (report: Report, customerId: string) => report.rows.filter((r) => r.customerId === customerId);

  it('reconciles a month with plan changes, late events, adjustments and a void', async () => {
    const second = await insertCustomer();
    await subscribe(second, 'starter', '2026-01-01T00:00:00Z');
    await db.pool.query('UPDATE subscriptions SET ended_at = $3 WHERE tenant_id = $1 AND customer_id = $2', [
      DEMO.acme,
      DEMO.acmeCustomer,
      '2026-11-15T00:00:00Z',
    ]);
    await subscribe(DEMO.acmeCustomer, 'growth', '2026-11-15T00:00:00Z');

    await ingest(DEMO.acmeCustomer, 'a-1', '70000', '2026-11-05T00:00:00Z');
    await ingest(DEMO.acmeCustomer, 'a-2', '80000', '2026-11-20T00:00:00Z');
    await ingest(second, 'b-1', '150000', '2026-11-10T00:00:00Z');
    const first = await run('2026-11');

    await ingest(DEMO.acmeCustomer, 'a-late', '12345.5', '2026-11-25T00:00:00Z');
    await ingest(second, 'b-late', '20000', '2026-11-12T00:00:00Z');
    await run('2026-11');

    const invoiceOfSecond = first.results.find((r) => r.customerId === second)!.invoiceId;
    const voided = await api.request('POST', `/v1/invoices/${invoiceOfSecond}/void`, { key: DEMO_KEYS.acme });
    expect(voided.status).toBe(200);
    await run('2026-11');

    const report = await reconcile();
    expect(report.rows.length).toBeGreaterThan(0);
    for (const row of report.rows) expect(row.status).toBe('matched');
    expect(report.aggregates).toEqual({ ok: true, mismatches: [] });
    expect(report.ok).toBe(true);

    const demo = rowsOf(report, DEMO.acmeCustomer);
    expect(demo.filter((r) => r.kind === 'fees')).toHaveLength(1);
    expect(demo.filter((r) => r.kind === 'usage').map((r) => r.planId)).toEqual(['starter', 'growth']);
    const growth = demo.find((r) => r.planId === 'growth')!;
    expect(growth.expectedQuantity).toBe('92345.5');
    expect(growth.invoicedQuantity).toBe('92345.5');
  });

  it("counts an event at the next month's first instant only in the next month", async () => {
    await ingest(DEMO.acmeCustomer, 'last', '150000', '2026-11-30T23:59:59.999999Z');
    await ingest(DEMO.acmeCustomer, 'next', '70000', '2026-12-01T00:00:00Z');
    await run('2026-11');

    const report = await reconcile();

    const usage = report.rows.find((r) => r.kind === 'usage')!;
    expect(usage.expectedQuantity).toBe('150000');
    expect(report.ok).toBe(true);
  });

  it('reports a late event that no run has adjusted yet', async () => {
    await ingest(DEMO.acmeCustomer, 'base', '100000', '2026-11-10T00:00:00Z');
    await run('2026-11');
    await ingest(DEMO.acmeCustomer, 'late-1', '50000', '2026-11-20T00:00:00Z');

    const report = await reconcile();

    const usage = report.rows.find((r) => r.kind === 'usage')!;
    expect(usage.status).toBe('pending_adjustment');
    expect(usage.expectedQuantity).toBe('150000');
    expect(usage.invoicedQuantity).toBe('100000');
    expect(report.ok).toBe(false);
  });

  it('reports a fee difference as a discrepancy even while a late event waits for an adjustment', async () => {
    await ingest(DEMO.acmeCustomer, 'base', '100000', '2026-11-10T00:00:00Z');
    await run('2026-11');
    // A plan edited after the invoice was issued: its fees no longer match, and adjustments bill usage only.
    await db.pool.query(
      `UPDATE plans SET definition = jsonb_set(definition, '{baseCents}', '5900') WHERE tenant_id = $1 AND id = 'starter'`,
      [DEMO.acme],
    );
    await ingest(DEMO.acmeCustomer, 'late-1', '50000', '2026-11-20T00:00:00Z');

    const report = await reconcile();

    const fees = report.rows.find((r) => r.kind === 'fees')!;
    expect(fees).toMatchObject({ expectedCents: '5900', invoicedCents: '4900', status: 'discrepancy' });
    expect(report.rows.find((r) => r.kind === 'usage')!.status).toBe('pending_adjustment');
  });

  it('reports an event that bypassed ingestion', async () => {
    await ingest(DEMO.acmeCustomer, 'base', '100000', '2026-11-10T00:00:00Z');
    await run('2026-11');
    await db.pool.query(
      `INSERT INTO usage_events (tenant_id, customer_id, meter, quantity, occurred_at, idempotency_key)
       VALUES ($1, $2, 'api_calls', 40000, '2026-11-11T00:00:00Z', 'direct-1')`,
      [DEMO.acme, DEMO.acmeCustomer],
    );

    const report = await reconcile();

    const usage = report.rows.find((r) => r.kind === 'usage')!;
    expect(usage.status).toBe('discrepancy');
    expect(usage.expectedQuantity).toBe('140000');
    expect(report.aggregates.ok).toBe(true);
    expect(report.ok).toBe(false);
  });

  it('reports an aggregate that drifted from the events', async () => {
    await ingest(DEMO.acmeCustomer, 'base', '100000', '2026-11-10T00:00:00Z');
    await run('2026-11');
    await db.pool.query(
      `UPDATE usage_daily SET quantity = quantity + 5 WHERE tenant_id = $1 AND customer_id = $2 AND day = '2026-11-10'`,
      [DEMO.acme, DEMO.acmeCustomer],
    );

    const report = await reconcile();

    expect(report.aggregates.ok).toBe(false);
    expect(report.aggregates.mismatches).toEqual([
      { customerId: DEMO.acmeCustomer, meter: 'api_calls', day: '2026-11-10', aggregate: '100005', raw: '100000' },
    ]);
    // The expected side comes from the raw events, so the drifted aggregate does not move the invoice comparison.
    expect(report.rows.find((r) => r.kind === 'usage')!.status).toBe('matched');
    expect(report.ok).toBe(false);
  });

  it('reports a month nobody ran as not invoiced', async () => {
    const report = await reconcile('2026-10');

    const fees = report.rows.find((r) => r.kind === 'fees')!;
    expect(fees.customerId).toBe(DEMO.acmeCustomer);
    expect(fees.status).toBe('not_invoiced');
    expect(fees.expectedCents).toBe('4900');
    expect(fees.invoicedCents).toBe('0');
    expect(report.ok).toBe(false);
  });

  it('reports accepted usage that no line can bill', async () => {
    const second = await insertCustomer();
    await subscribe(second, 'starter', '2026-12-01T00:00:00Z');
    await db.pool.query(
      `INSERT INTO usage_events (tenant_id, customer_id, meter, quantity, occurred_at, idempotency_key)
       VALUES ($1, $2, 'api_calls', 7, '2026-11-11T00:00:00Z', 'orphan-1')`,
      [DEMO.acme, second],
    );

    const report = await reconcile();

    // Its subscription starts in December: November has no fees to bill and the event is its only row.
    const rows = rowsOf(report, second);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'usage', planId: null });
    expect(rows[0]).toMatchObject({ meter: 'api_calls', expectedQuantity: '7', invoicedQuantity: '0', status: 'discrepancy' });
    expect(report.ok).toBe(false);
  });

  it('refuses a month that has not ended and a malformed month', async () => {
    const now = new Date();
    const current = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const open = await api.request('GET', `/v1/reconciliation?month=${current}`, { key: DEMO_KEYS.acme });
    expect(open.status).toBe(400);
    expect(open.body.message).toBe('month has not ended');
    for (const bad of ['2026-13', 'november', '']) {
      const res = await api.request('GET', `/v1/reconciliation?month=${bad}`, { key: DEMO_KEYS.acme });
      expect(res.status).toBe(400);
    }
    const missing = await api.request('GET', '/v1/reconciliation', { key: DEMO_KEYS.acme });
    expect(missing.status).toBe(400);
  });
});
