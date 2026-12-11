import { PlanDefinitionError } from '@meterflow/billing-core';
import { EventsService } from '../../src/events.service';
import { InvoiceService } from '../../src/invoice.service';
import { Metrics } from '../../src/metrics';
import { DEMO, seedDemo } from '../../src/seed';
import { TestDatabase, createTestDatabase } from './support/test-db';

const utc = (day: string) => `${day}T00:00:00Z`;

describe('money and quantities', () => {
  let db: TestDatabase;
  let events: EventsService;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    events = new EventsService(db.app);
    await events.ingest(DEMO.acme, [
      {
        idempotencyKey: 'storage-1',
        customerId: DEMO.acmeCustomer,
        meter: 'storage_gb',
        quantity: '0.1',
        occurredAt: '2026-11-10T00:00:00Z',
      },
      {
        idempotencyKey: 'storage-2',
        customerId: DEMO.acmeCustomer,
        meter: 'storage_gb',
        quantity: '0.2',
        occurredAt: '2026-11-20T00:00:00Z',
      },
    ]);
  });

  afterEach(async () => {
    await db.drop();
  });

  it('sums fractional usage exactly', async () => {
    const usage = await events.usage(DEMO.acme, DEMO.acmeCustomer, utc('2026-11-01'), utc('2026-12-01'));
    expect(usage).toEqual({ storage_gb: '0.3' });
  });

  // The texts as a client sends them: the API receives them as JSON numbers, i.e. as doubles.
  it.each([
    '1e-7',
    '0.1234567',
    '1e14',
    '0.30000000000000004',
    '99999999999999.99',
    '12345678901234.567891',
    '12345678901234.000001',
    '1.0000000000000001',
    '0.30000000000000001',
  ])(
    'refuses the JSON quantity %s instead of changing it or overflowing the column',
    async (json) => {
      const quantity = JSON.parse(json) as number;
      const event = {
        idempotencyKey: `q-${json}`,
        customerId: DEMO.acmeCustomer,
        meter: 'storage_gb',
        quantity,
        occurredAt: '2026-11-15T00:00:00Z',
      };
      const result = await events.ingest(DEMO.acme, [event]);
      expect(result.results[0]).toMatchObject({ status: 'rejected', reason: 'invalid_quantity' });

      const { rows } = await db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM usage_events WHERE idempotency_key = $1`,
        [event.idempotencyKey],
      );
      expect(rows[0].n).toBe(0);
    },
  );

  it('stores the largest and the smallest quantity the column holds exactly', async () => {
    await events.ingest(DEMO.acme, [
      {
        idempotencyKey: 'big',
        customerId: DEMO.acmeCustomer,
        meter: 'api_calls',
        quantity: '12345678901234.5',
        occurredAt: '2026-11-15T00:00:00Z',
      },
      {
        idempotencyKey: 'small',
        customerId: DEMO.acmeCustomer,
        meter: 'api_calls',
        quantity: '0.000001',
        occurredAt: '2026-11-15T00:00:00Z',
      },
    ]);

    const { rows } = await db.pool.query<{ q: string }>(
      `SELECT quantity::text AS q FROM usage_events WHERE idempotency_key IN ('big', 'small') ORDER BY quantity`,
    );
    expect(rows.map((r) => r.q)).toEqual(['0.000001', '12345678901234.500000']);
  });

  it('stores the exact quantity on the invoice line', async () => {
    await new InvoiceService(db.app, events, new Metrics()).run(DEMO.acme, '2026-11');

    const { rows } = await db.pool.query<{ quantity: string; amount_cents: string }>(
      `SELECT l.quantity::text AS quantity, l.amount_cents::text AS amount_cents
         FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
        WHERE i.customer_id = $1 AND l.description = 'Usage: storage_gb'`,
      [DEMO.acmeCustomer],
    );
    // 0.3 GB at $0.023 = 0.69 cents, billed as 1 cent.
    expect(rows).toEqual([{ quantity: '0.3', amount_cents: '1' }]);
  });

  it('bills nobody when any subscribed plan of the tenant is broken', async () => {
    const broken = '00000000-0000-4000-8000-0000000000b9';
    await db.pool.query(`INSERT INTO plans (id, tenant_id, definition) VALUES ('broken', $1, $2)`, [
      DEMO.acme,
      JSON.stringify({ id: 'broken', name: 'Broken', baseCents: 100, meters: { seats: { model: 'per_unit', unitPrice: 2 } } }),
    ]);
    await db.pool.query(`INSERT INTO customers (id, tenant_id, name) VALUES ($1, $2, 'Broken Ltd')`, [broken, DEMO.acme]);
    await db.pool.query(
      `INSERT INTO subscriptions (tenant_id, customer_id, plan_id, started_at) VALUES ($1, $2, 'broken', '2026-01-01T00:00:00Z')`,
      [DEMO.acme, broken],
    );

    await expect(new InvoiceService(db.app, events, new Metrics()).run(DEMO.acme, '2026-11')).rejects.toThrow(
      /meters\.seats\.unitPrice/,
    );

    const { rows } = await db.pool.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM invoices WHERE tenant_id = $1) + (SELECT count(*) FROM outbox WHERE tenant_id = $1) AS n`,
      [DEMO.acme],
    );
    expect(Number(rows[0].n)).toBe(0);
  });

  it('refuses to bill with a stored plan whose price is not a decimal string', async () => {
    await db.pool.query(
      `UPDATE plans SET definition = jsonb_set(definition, '{meters,storage_gb,unitPrice}', '0.023'::jsonb)
        WHERE tenant_id = $1 AND id = 'starter'`,
      [DEMO.acme],
    );

    await expect(new InvoiceService(db.app, events, new Metrics()).run(DEMO.acme, '2026-11')).rejects.toThrow(
      PlanDefinitionError,
    );

    const { rows } = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM invoices WHERE tenant_id = $1`,
      [DEMO.acme],
    );
    expect(rows[0].n).toBe(0);
  });
});
