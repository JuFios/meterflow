import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

const BULK = {
  id: 'bulk',
  name: 'Bulk',
  baseCents: 0,
  meters: {
    storage_gb: {
      model: 'volume',
      tiers: [
        { upTo: '100', unitPrice: '0.10' },
        { upTo: null, unitPrice: '0.05' },
      ],
    },
  },
};

describe('adjustment documents', () => {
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

  async function run(month: string) {
    const res = await api.request('POST', '/v1/invoices/run', { key: DEMO_KEYS.acme, body: { month } });
    expect(res.status).toBeLessThan(300);
    return res.body;
  }

  async function ingest(idempotencyKey: string, quantity: string, occurredAt: string, meter = 'api_calls') {
    const res = await api.request('POST', '/v1/events', {
      key: DEMO_KEYS.acme,
      body: { events: [{ idempotencyKey, customerId: DEMO.acmeCustomer, meter, quantity, occurredAt }] },
    });
    expect(res.status).toBe(200);
    expect(res.body.accepted).toBe(1);
  }

  async function get(id: number | string) {
    const res = await api.request('GET', `/v1/invoices/${id}`, { key: DEMO_KEYS.acme });
    expect(res.status).toBe(200);
    return res.body;
  }

  async function outbox(type: string) {
    const { rows } = await db.pool.query<{ payload: Record<string, unknown> }>(
      'SELECT payload FROM outbox WHERE tenant_id = $1 AND type = $2 ORDER BY id',
      [DEMO.acme, type],
    );
    return rows.map((r) => r.payload);
  }

  async function marks(): Promise<number> {
    const { rows } = await db.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM late_periods WHERE tenant_id = $1',
      [DEMO.acme],
    );
    return rows[0].n;
  }

  /** Issues November with 100000 calls, then adds a late event of 50000; returns the invoice id. */
  async function issuedWithLateEvent(): Promise<number> {
    await ingest('base', '100000', '2026-11-10T00:00:00Z');
    const first = await run('2026-11');
    await ingest('late-1', '50000', '2026-11-20T00:00:00Z');
    return first.invoiceIds[0];
  }

  it("bills a late event at the tier the period's total reaches", async () => {
    await ingest('base', '100000', '2026-11-10T00:00:00Z');
    const first = await run('2026-11');
    const invoiceId: number = first.invoiceIds[0];
    const regular = await get(invoiceId);
    expect(regular.status).toBe('issued');
    expect(regular.lines.find((l: { kind: string }) => l.kind === 'usage').amount_cents).toBe('0');

    await ingest('late-1', '50000', '2026-11-20T00:00:00Z');
    const second = await run('2026-11');

    expect(second.adjustmentIds).toHaveLength(1);
    const adjustment = await get(second.adjustmentIds[0]);
    expect(adjustment).toMatchObject({
      kind: 'adjustment',
      adjusts_invoice_id: String(invoiceId),
      seq: 1,
      status: 'issued',
      total_cents: '11500',
    });
    expect(adjustment.lines).toHaveLength(1);
    expect(adjustment.lines[0]).toMatchObject({
      kind: 'adjustment',
      meter: 'api_calls',
      quantity: '50000',
      amount_cents: '11500',
    });
    expect(await marks()).toBe(0);
    expect((await get(invoiceId)).total_cents).toBe('4900');
    const messages = await outbox('adjustment.issued');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ adjustsInvoiceId: invoiceId, totalCents: '11500', kind: 'adjustment' });
  });

  it('adds a second adjustment for a second late event', async () => {
    await issuedWithLateEvent();
    await run('2026-11');
    await ingest('late-2', '10000', '2026-11-21T00:00:00Z');

    const third = await run('2026-11');

    expect(third.adjustmentIds).toHaveLength(1);
    const adjustment = await get(third.adjustmentIds[0]);
    expect(adjustment.seq).toBe(2);
    expect(adjustment.lines[0]).toMatchObject({ quantity: '10000', amount_cents: '2300' });
  });

  it('records late usage inside a free tier on a 0-cent adjustment', async () => {
    await ingest('base', '50000', '2026-11-10T00:00:00Z');
    await run('2026-11');
    await ingest('late-1', '10000', '2026-11-20T00:00:00Z');

    const second = await run('2026-11');

    expect(second.adjustmentIds).toHaveLength(1);
    const adjustment = await get(second.adjustmentIds[0]);
    expect(adjustment.total_cents).toBe('0');
    expect(adjustment.lines).toHaveLength(1);
    expect(adjustment.lines[0]).toMatchObject({ quantity: '10000', amount_cents: '0' });
  });

  it('credits the customer when late usage lowers a volume price', async () => {
    await db.pool.query(`INSERT INTO plans (id, tenant_id, definition) VALUES ('bulk', $1, $2)`, [
      DEMO.acme,
      JSON.stringify(BULK),
    ]);
    await db.pool.query(`UPDATE subscriptions SET plan_id = 'bulk' WHERE tenant_id = $1 AND customer_id = $2`, [
      DEMO.acme,
      DEMO.acmeCustomer,
    ]);
    await ingest('base', '100', '2026-11-10T00:00:00Z', 'storage_gb');
    const first = await run('2026-11');
    const usage = (await get(first.invoiceIds[0])).lines.find((l: { kind: string }) => l.kind === 'usage');
    expect(usage.amount_cents).toBe('1000');
    await ingest('late-1', '1', '2026-11-20T00:00:00Z', 'storage_gb');

    const second = await run('2026-11');

    const adjustment = await get(second.adjustmentIds[0]);
    expect(adjustment.lines[0]).toMatchObject({ quantity: '1', amount_cents: '-495' });
    expect(adjustment.total_cents).toBe('-495');
  });

  it('runs of a later month process earlier marks', async () => {
    await issuedWithLateEvent();
    const { rows } = await db.pool.query<{ m: string }>(`SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM') AS m`);

    const current = await run(rows[0].m);

    expect(current.adjustmentIds).toHaveLength(1);
    expect(await marks()).toBe(0);
  });

  it('creates one adjustment under parallel runs', async () => {
    const invoiceId = await issuedWithLateEvent();

    const bodies = await Promise.all(Array.from({ length: 10 }, () => run('2026-11')));

    expect(bodies.reduce((n, b) => n + b.adjustmentIds.length, 0)).toBe(1);
    const { rows } = await db.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM invoices WHERE tenant_id = $1 AND adjusts_invoice_id = $2',
      [DEMO.acme, invoiceId],
    );
    expect(rows[0].n).toBe(1);
  });

  it('voids an invoice together with its adjustments', async () => {
    const invoiceId = await issuedWithLateEvent();
    const second = await run('2026-11');
    const adjustmentId: number = second.adjustmentIds[0];
    await ingest('late-2', '10', '2026-11-22T00:00:00Z');
    expect(await marks()).toBe(1);

    const res = await api.request('POST', `/v1/invoices/${invoiceId}/void`, { key: DEMO_KEYS.acme });

    expect(res.status).toBeLessThan(300);
    expect(res.body).toEqual({ id: invoiceId, status: 'void', voidedAdjustmentIds: [adjustmentId] });
    expect((await get(invoiceId)).status).toBe('void');
    expect((await get(adjustmentId)).status).toBe('void');
    const voided = await outbox('invoice.voided');
    expect(voided).toHaveLength(1);
    expect(voided[0]).toMatchObject({ invoiceId, voidedAdjustmentIds: [adjustmentId] });
    expect(await marks()).toBe(0);

    const again = await run('2026-11');
    expect(again.adjustmentIds).toEqual([]);
    expect(again.invoiceIds).toHaveLength(1);
    const fresh = await get(again.invoiceIds[0]);
    expect(fresh.status).toBe('issued');
    const usage = fresh.lines.find((l: { kind: string }) => l.kind === 'usage');
    expect(usage.quantity).toBe('150010');
  });

  it('refuses to void an adjustment directly', async () => {
    await issuedWithLateEvent();
    const second = await run('2026-11');
    const adjustmentId: number = second.adjustmentIds[0];

    const res = await api.request('POST', `/v1/invoices/${adjustmentId}/void`, { key: DEMO_KEYS.acme });

    expect(res.status).toBe(409);
    expect((await get(adjustmentId)).status).toBe('issued');
    expect(await outbox('invoice.voided')).toHaveLength(0);
  });

  it('shows adjustments with their invoice', async () => {
    const invoiceId = await issuedWithLateEvent();
    const second = await run('2026-11');
    const adjustmentId: number = second.adjustmentIds[0];

    const regular = await get(invoiceId);
    expect(regular.kind).toBe('regular');
    expect(regular.adjustments).toEqual([
      expect.objectContaining({ id: String(adjustmentId), seq: 1, status: 'issued', total_cents: '11500' }),
    ]);
    const adjustment = await get(adjustmentId);
    expect(adjustment).toMatchObject({ kind: 'adjustment', adjusts_invoice_id: String(invoiceId), seq: 1 });
    expect(adjustment.adjustments).toBeUndefined();
    const list = await api.request('GET', '/v1/invoices', { key: DEMO_KEYS.acme });
    expect(list.body.map((i: { kind: string }) => i.kind).sort()).toEqual(['adjustment', 'regular']);
  });
});
