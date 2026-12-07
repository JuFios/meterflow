import { EventsService } from '../../src/events.service';
import { InvoiceService } from '../../src/invoice.service';
import { DEMO, seedDemo } from '../../src/seed';
import { TestDatabase, asDb, createTestDatabase } from './support/test-db';

const utc = (day: string) => new Date(`${day}T00:00:00Z`);

describe('money and quantities', () => {
  let db: TestDatabase;
  let events: EventsService;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    events = new EventsService(asDb(db.pool));
    await events.ingest(DEMO.acme, [
      {
        idempotencyKey: 'storage-1',
        customerId: DEMO.acmeCustomer,
        meter: 'storage_gb',
        quantity: 0.1,
        occurredAt: '2026-11-10T00:00:00Z',
      },
      {
        idempotencyKey: 'storage-2',
        customerId: DEMO.acmeCustomer,
        meter: 'storage_gb',
        quantity: 0.2,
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

  it('stores the exact quantity on the invoice line', async () => {
    await new InvoiceService(asDb(db.pool), events).run(DEMO.acme, '2026-11');

    const { rows } = await db.pool.query<{ quantity: string; amount_cents: string }>(
      `SELECT l.quantity::text AS quantity, l.amount_cents::text AS amount_cents
         FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
        WHERE i.customer_id = $1 AND l.description = 'Usage: storage_gb'`,
      [DEMO.acmeCustomer],
    );
    // 0.3 GB at $0.023 = 0.69 cents, billed as 1 cent.
    expect(rows).toEqual([{ quantity: '0.3', amount_cents: '1' }]);
  });
});
