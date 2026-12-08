import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

interface LineRow {
  kind: string;
  plan_id: string;
  segment_start: string;
  segment_end: string;
  meter: string | null;
  quantity: string;
  amount_cents: string;
  description: string;
}

describe('invoice segments', () => {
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

  async function endStarter(endedAt: string) {
    await db.pool.query('UPDATE subscriptions SET ended_at = $3 WHERE tenant_id = $1 AND customer_id = $2', [
      DEMO.acme,
      DEMO.acmeCustomer,
      endedAt,
    ]);
  }

  async function addSubscription(planId: string, startedAt: string) {
    await db.pool.query(
      'INSERT INTO subscriptions (tenant_id, customer_id, plan_id, started_at) VALUES ($1, $2, $3, $4)',
      [DEMO.acme, DEMO.acmeCustomer, planId, startedAt],
    );
  }

  async function switchToGrowth(at: string) {
    await endStarter(at);
    await addSubscription('growth', at);
  }

  async function ingest(idempotencyKey: string, quantity: string, occurredAt: string) {
    const res = await api.request('POST', '/v1/events', {
      key: DEMO_KEYS.acme,
      body: { events: [{ idempotencyKey, customerId: DEMO.acmeCustomer, meter: 'api_calls', quantity, occurredAt }] },
    });
    expect(res.status).toBe(200);
    expect(res.body.accepted).toBe(1);
  }

  async function run(month: string) {
    const res = await api.request('POST', '/v1/invoices/run', { key: DEMO_KEYS.acme, body: { month } });
    expect(res.status).toBeLessThan(300);
    return res.body as { results: { customerId: string; invoiceId: number; status: string }[] };
  }

  async function invoiceOf(customerId: string, month = '2026-11') {
    const body = await run(month);
    return body.results.find((r) => r.customerId === customerId);
  }

  async function read(invoiceId: number) {
    const res = await api.request('GET', `/v1/invoices/${invoiceId}`, { key: DEMO_KEYS.acme });
    expect(res.status).toBe(200);
    return res.body as { total_cents: string; status: string; lines: LineRow[] };
  }

  const summary = (lines: LineRow[]) =>
    lines.map((l) => ({
      kind: l.kind,
      plan: l.plan_id,
      start: new Date(l.segment_start).toISOString(),
      end: new Date(l.segment_end).toISOString(),
      meter: l.meter,
      quantity: String(l.quantity),
      amount: String(l.amount_cents),
    }));

  it('bills a plan change in the middle of the month by segments', async () => {
    await switchToGrowth('2026-11-15T00:00:00Z');
    await ingest('a', '200000', '2026-11-10T12:00:00Z');
    await ingest('b', '1000', '2026-11-20T12:00:00Z');

    const result = await invoiceOf(DEMO.acmeCustomer);
    expect(result?.status).toBe('issued');
    const invoice = await read(result!.invoiceId);

    expect(summary(invoice.lines)).toEqual([
      {
        kind: 'base',
        plan: 'starter',
        start: '2026-11-01T00:00:00.000Z',
        end: '2026-11-15T00:00:00.000Z',
        meter: null,
        quantity: '1',
        amount: '4900',
      },
      {
        kind: 'proration_credit',
        plan: 'starter',
        start: '2026-11-01T00:00:00.000Z',
        end: '2026-11-15T00:00:00.000Z',
        meter: null,
        quantity: '16',
        amount: '-2613',
      },
      {
        kind: 'proration_charge',
        plan: 'growth',
        start: '2026-11-15T00:00:00.000Z',
        end: '2026-12-01T00:00:00.000Z',
        meter: null,
        quantity: '16',
        amount: '5280',
      },
      {
        kind: 'usage',
        plan: 'starter',
        start: '2026-11-01T00:00:00.000Z',
        end: '2026-11-15T00:00:00.000Z',
        meter: 'api_calls',
        quantity: '200000',
        amount: '23000',
      },
      {
        kind: 'usage',
        plan: 'growth',
        start: '2026-11-15T00:00:00.000Z',
        end: '2026-12-01T00:00:00.000Z',
        meter: 'api_calls',
        quantity: '1000',
        amount: '100',
      },
    ]);
    expect(invoice.lines[2].description).toBe('Growth from 2026-11-15');
    expect(String(invoice.total_cents)).toBe('30667');
  });

  it('does not bill a customer whose subscription ended before the month', async () => {
    await endStarter('2026-10-01T00:00:00Z');

    const body = await run('2026-11');

    expect(body.results.find((r) => r.customerId === DEMO.acmeCustomer)).toBeUndefined();
    expect(body.results).toEqual([]);
    const other = await api.request('POST', '/v1/invoices/run', { key: DEMO_KEYS.globex, body: { month: '2026-11' } });
    expect(other.body.results.map((r: { customerId: string }) => r.customerId)).toEqual([DEMO.globexCustomer]);
  });

  it("does not bill a subscription that ends at the month's first instant", async () => {
    await endStarter('2026-11-01T00:00:00Z');

    const body = await run('2026-11');

    expect(body.results.find((r) => r.customerId === DEMO.acmeCustomer)).toBeUndefined();
    const { rows } = await db.pool.query(
      'SELECT 1 FROM invoices WHERE tenant_id = $1 AND customer_id = $2 AND period_start = $3',
      [DEMO.acme, DEMO.acmeCustomer, '2026-11-01T00:00:00Z'],
    );
    expect(rows).toHaveLength(0);
  });

  it('bills a subscription that starts in the middle of the month for its days only', async () => {
    await db.pool.query('DELETE FROM subscriptions WHERE tenant_id = $1 AND customer_id = $2', [
      DEMO.acme,
      DEMO.acmeCustomer,
    ]);
    await addSubscription('starter', '2026-11-10T00:00:00Z');

    const result = await invoiceOf(DEMO.acmeCustomer);
    const invoice = await read(result!.invoiceId);

    expect(summary(invoice.lines)).toEqual([
      {
        kind: 'proration_charge',
        plan: 'starter',
        start: '2026-11-10T00:00:00.000Z',
        end: '2026-12-01T00:00:00.000Z',
        meter: null,
        quantity: '21',
        amount: '3430',
      },
    ]);
    expect(String(invoice.total_cents)).toBe('3430');
  });

  it('bills a cancellation in the middle of the month with a credit', async () => {
    await endStarter('2026-11-21T00:00:00Z');

    const result = await invoiceOf(DEMO.acmeCustomer);
    const invoice = await read(result!.invoiceId);

    expect(invoice.lines.map((l) => [l.kind, String(l.amount_cents)])).toEqual([
      ['base', '4900'],
      ['proration_credit', '-1633'],
    ]);
    expect(String(invoice.total_cents)).toBe('3267');
  });

  it('prices usage by the plan of the segment it falls in', async () => {
    await switchToGrowth('2026-11-15T00:00:00Z');
    await ingest('before', '150000', '2026-11-14T23:59:59Z');
    await ingest('after', '150000', '2026-11-15T00:00:00Z');

    const result = await invoiceOf(DEMO.acmeCustomer);
    const invoice = await read(result!.invoiceId);

    const usage = invoice.lines.filter((l) => l.kind === 'usage');
    expect(usage.map((l) => [l.plan_id, String(l.quantity), String(l.amount_cents)])).toEqual([
      ['starter', '150000', '11500'],
      ['growth', '150000', '15000'],
    ]);
    expect(String(invoice.total_cents)).toBe('34067');
  });
});
