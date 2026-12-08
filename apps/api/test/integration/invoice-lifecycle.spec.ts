import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

const NOVEMBER = '2026-11';

interface OutboxRow {
  type: string;
  payload: Record<string, unknown>;
}

describe('invoice lifecycle', () => {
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

  // The database clock decides which month is open, exactly as the billing run does.
  async function monthOf(offset: string): Promise<string> {
    const { rows } = await db.pool.query<{ month: string }>(
      `SELECT to_char((now() + $1::interval) AT TIME ZONE 'UTC', 'YYYY-MM') AS month`,
      [offset],
    );
    return rows[0].month;
  }
  const openMonth = () => monthOf('0 seconds');
  const nextMonth = () => monthOf('1 month');

  async function run(month: string) {
    const res = await api.request('POST', '/v1/invoices/run', { key: DEMO_KEYS.acme, body: { month } });
    expect(res.status).toBeLessThan(300);
    return res.body;
  }

  async function ingest(idempotencyKey: string, quantity: string, occurredAt: string) {
    const res = await api.request('POST', '/v1/events', {
      key: DEMO_KEYS.acme,
      body: { events: [{ idempotencyKey, customerId: DEMO.acmeCustomer, meter: 'api_calls', quantity, occurredAt }] },
    });
    expect(res.status).toBe(200);
    expect(res.body.accepted).toBe(1);
  }

  async function outbox(): Promise<OutboxRow[]> {
    const { rows } = await db.pool.query<OutboxRow>(
      'SELECT type, payload FROM outbox WHERE tenant_id = $1 ORDER BY id',
      [DEMO.acme],
    );
    return rows;
  }

  async function snapshot(id: number | string) {
    const invoice = await db.pool.query('SELECT * FROM invoices WHERE tenant_id = $1 AND id = $2', [DEMO.acme, id]);
    const lines = await db.pool.query('SELECT * FROM invoice_lines WHERE tenant_id = $1 AND invoice_id = $2 ORDER BY id', [
      DEMO.acme,
      id,
    ]);
    return { invoice: invoice.rows, lines: lines.rows };
  }

  async function insertDraft(period: string, total: number, line?: { description: string; amount: number }) {
    const [year, month] = period.split('-').map(Number);
    const start = new Date(Date.UTC(year, month - 1, 1)).toISOString();
    const end = new Date(Date.UTC(year, month, 1)).toISOString();
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO invoices (tenant_id, customer_id, period_start, period_end, total_cents, status)
       VALUES ($1, $2, $3, $4, $5, 'draft') RETURNING id`,
      [DEMO.acme, DEMO.acmeCustomer, start, end, total],
    );
    if (line) {
      await db.pool.query(
        `INSERT INTO invoice_lines (tenant_id, invoice_id, kind, description, quantity, amount_cents)
         VALUES ($1, $2, 'usage', $3, 1, $4)`,
        [DEMO.acme, rows[0].id, line.description, line.amount],
      );
    }
    return rows[0].id;
  }

  it('keeps a draft for a month that has not ended and refreshes it on every run', async () => {
    const month = await openMonth();
    const first = `${month}-01T00:00:00Z`;
    await ingest('open-1', '150000', first);

    const one = await run(month);
    expect(one.results).toHaveLength(1);
    expect(one.results[0].status).toBe('draft');

    await ingest('open-2', '50000', first);
    const two = await run(month);
    expect(two.results[0].status).toBe('draft');
    expect(two.results[0].invoiceId).toBe(one.results[0].invoiceId);

    const invoice = await api.request('GET', `/v1/invoices/${two.results[0].invoiceId}`, { key: DEMO_KEYS.acme });
    expect(invoice.status).toBe(200);
    expect(invoice.body.status).toBe('draft');
    const usage = invoice.body.lines.find((l: { description: string }) => l.description === 'Usage: api_calls');
    expect(usage.quantity).toBe('200000');
    const sum = invoice.body.lines.reduce((acc: bigint, l: { amount_cents: string }) => acc + BigInt(l.amount_cents), 0n);
    expect(BigInt(invoice.body.total_cents)).toBe(sum);
    expect(await outbox()).toHaveLength(0);
  });

  it('issues the draft once the month has ended', async () => {
    const stale = await insertDraft(NOVEMBER, 999, { description: 'stale', amount: 999 });
    await ingest('nov-1', '150000', '2026-11-10T00:00:00Z');

    const result = await run(NOVEMBER);

    expect(result.results).toEqual([{ customerId: DEMO.acmeCustomer, invoiceId: Number(stale), status: 'issued' }]);
    const invoice = await api.request('GET', `/v1/invoices/${stale}`, { key: DEMO_KEYS.acme });
    expect(invoice.body.status).toBe('issued');
    expect(invoice.body.issued_at).toBeTruthy();
    expect(invoice.body.total_cents).toBe('16400');
    expect(
      invoice.body.lines.map((l: { description: string; amount_cents: string }) => [l.description, l.amount_cents]),
    ).toEqual([
      ['Starter base fee', '4900'],
      ['Usage: api_calls', '11500'],
    ]);
    const messages = await outbox();
    expect(messages).toHaveLength(1);
    expect(messages[0].type).toBe('invoice.issued');
    expect(messages[0].payload).toMatchObject({ invoiceId: Number(stale), totalCents: '16400' });
  });

  it('reports what each run did', async () => {
    const first = await run(NOVEMBER);
    const id = first.results[0].invoiceId;
    expect(first).toMatchObject({
      month: NOVEMBER,
      adjustmentIds: [],
      results: [{ customerId: DEMO.acmeCustomer, invoiceId: id, status: 'issued' }],
    });

    const again = await run(NOVEMBER);
    expect(again.results).toEqual([{ customerId: DEMO.acmeCustomer, invoiceId: id, status: 'already_issued' }]);
  });

  it('refuses to run a month that has not started', async () => {
    const res = await api.request('POST', '/v1/invoices/run', {
      key: DEMO_KEYS.acme,
      body: { month: await nextMonth() },
    });

    expect(res.status).toBe(400);
    const { rows } = await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM invoices');
    expect(rows[0].n).toBe(0);
  });

  describe('an issued document', () => {
    const cases: [string, string][] = [
      ['raise the total', 'UPDATE invoices SET total_cents = total_cents + 1 WHERE tenant_id = $1 AND id = $2'],
      ['turn back into a draft', `UPDATE invoices SET status = 'draft', issued_at = NULL WHERE tenant_id = $1 AND id = $2`],
      [
        'gain a line',
        `INSERT INTO invoice_lines (tenant_id, invoice_id, kind, description, quantity, amount_cents)
         VALUES ($1, $2, 'usage', 'x', 1, 1)`,
      ],
      ['change a line', 'UPDATE invoice_lines SET amount_cents = amount_cents + 1 WHERE tenant_id = $1 AND invoice_id = $2'],
      ['lose its lines', 'DELETE FROM invoice_lines WHERE tenant_id = $1 AND invoice_id = $2'],
      ['be deleted', 'DELETE FROM invoices WHERE tenant_id = $1 AND id = $2'],
    ];

    it.each(cases.flatMap(([label, sql]) => (['app', 'owner'] as const).map((who) => [label, sql, who] as const)))(
      'refuses to change an issued document: %s (%s)',
      async (_label, sql, who) => {
        const id = (await run(NOVEMBER)).results[0].invoiceId;
        const before = await snapshot(id);

        const attempt =
          who === 'app'
            ? db.app.withTenant(DEMO.acme, (q) => q.query(sql, [DEMO.acme, id]))
            : db.pool.query(sql, [DEMO.acme, id]);

        const error = await attempt.then(
          () => undefined,
          (err: { code?: string }) => err,
        );
        expect(error).toBeDefined();
        expect(['23000', '42501']).toContain(error!.code);
        if (who === 'owner') expect(error!.code).toBe('23000');
        expect(await snapshot(id)).toEqual(before);
      },
    );
  });

  it('refuses to change a void document', async () => {
    const id = (await run(NOVEMBER)).results[0].invoiceId;
    const voided = await api.request('POST', `/v1/invoices/${id}/void`, { key: DEMO_KEYS.acme });
    expect(voided.status).toBe(200);
    const sql = `UPDATE invoices SET status = 'issued', voided_at = NULL WHERE tenant_id = $1 AND id = $2`;

    await expect(db.pool.query(sql, [DEMO.acme, id])).rejects.toMatchObject({ code: '23000' });
    const asApp = await db.app
      .withTenant(DEMO.acme, (q) => q.query(sql, [DEMO.acme, id]))
      .then(
        () => undefined,
        (err: { code?: string }) => err,
      );
    expect(['23000', '42501']).toContain(asApp?.code);
  });

  it('refuses to insert an invoice that is not a draft', async () => {
    await expect(
      db.pool.query(
        `INSERT INTO invoices (tenant_id, customer_id, period_start, period_end, total_cents, status, issued_at)
         VALUES ($1, $2, '2026-10-01T00:00:00Z', '2026-11-01T00:00:00Z', 0, 'issued', now())`,
        [DEMO.acme, DEMO.acmeCustomer],
      ),
    ).rejects.toMatchObject({ code: '23000' });
  });

  it('refuses to issue a document whose lines do not add up', async () => {
    const id = await insertDraft('2026-10', 100, { description: 'short', amount: 90 });

    await expect(
      db.pool.query(`UPDATE invoices SET status = 'issued', issued_at = now() WHERE tenant_id = $1 AND id = $2`, [
        DEMO.acme,
        id,
      ]),
    ).rejects.toMatchObject({ code: '23000' });
  });

  it('voids an issued invoice and lets the next run issue a new one', async () => {
    const x = (await run(NOVEMBER)).results[0].invoiceId;

    const voided = await api.request('POST', `/v1/invoices/${x}/void`, { key: DEMO_KEYS.acme });
    expect(voided.status).toBe(200);
    expect(voided.body).toEqual({ id: x, status: 'void', voidedAdjustmentIds: [] });
    expect((await outbox()).filter((m) => m.type === 'invoice.voided')).toHaveLength(1);

    const again = await run(NOVEMBER);
    const y = again.results[0].invoiceId;
    expect(y).not.toBe(x);
    expect(again.results[0].status).toBe('issued');

    const old = await api.request('GET', `/v1/invoices/${x}`, { key: DEMO_KEYS.acme });
    expect(old.body.status).toBe('void');
    expect(old.body.voided_at).toBeTruthy();
    const fresh = await api.request('GET', `/v1/invoices/${y}`, { key: DEMO_KEYS.acme });
    expect(fresh.body.status).toBe('issued');
  });

  it('refuses to void a draft or a void invoice', async () => {
    const draft = (await run(await openMonth())).results[0].invoiceId;
    const refusedDraft = await api.request('POST', `/v1/invoices/${draft}/void`, { key: DEMO_KEYS.acme });
    expect(refusedDraft.status).toBe(409);

    const x = (await run(NOVEMBER)).results[0].invoiceId;
    expect((await api.request('POST', `/v1/invoices/${x}/void`, { key: DEMO_KEYS.acme })).status).toBe(200);
    const refusedVoid = await api.request('POST', `/v1/invoices/${x}/void`, { key: DEMO_KEYS.acme });
    expect(refusedVoid.status).toBe(409);
  });

  it('lets one of two concurrent voids win', async () => {
    const x = (await run(NOVEMBER)).results[0].invoiceId;

    const responses = await Promise.all([
      api.request('POST', `/v1/invoices/${x}/void`, { key: DEMO_KEYS.acme }),
      api.request('POST', `/v1/invoices/${x}/void`, { key: DEMO_KEYS.acme }),
    ]);

    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await outbox()).filter((m) => m.type === 'invoice.voided')).toHaveLength(1);
  });
});
