import { EventsService } from '../../src/events.service';
import { InvoiceService } from '../../src/invoice.service';
import { Metrics } from '../../src/metrics';
import { DEMO, seedDemo } from '../../src/seed';
import { TestDatabase, createTestDatabase } from './support/test-db';

const utc = (iso: string) => `${iso}T00:00:00Z`;

describe('billing period boundaries', () => {
  let db: TestDatabase;
  let events: EventsService;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    events = new EventsService(db.app);
  });

  afterEach(async () => {
    await db.drop();
  });

  it("counts an event at the next period's first instant only in the next period", async () => {
    await events.ingest(DEMO.acme, [
      {
        idempotencyKey: 'boundary-1',
        customerId: DEMO.acmeCustomer,
        meter: 'api_calls',
        quantity: '7',
        occurredAt: '2026-12-01T00:00:00Z',
      },
    ]);

    const november = await events.usage(DEMO.acme, DEMO.acmeCustomer, utc('2026-11-01'), utc('2026-12-01'));
    const december = await events.usage(DEMO.acme, DEMO.acmeCustomer, utc('2026-12-01'), utc('2027-01-01'));

    expect(november).toEqual({});
    expect(december).toEqual({ api_calls: '7' });
  });

  it('bills the first and last minutes of the month in that month whatever the server time zone', async () => {
    await events.ingest(DEMO.acme, [
      {
        idempotencyKey: 'first-minutes',
        customerId: DEMO.acmeCustomer,
        meter: 'api_calls',
        quantity: '5',
        occurredAt: '2026-11-01T00:30:00Z',
      },
      {
        idempotencyKey: 'previous-month',
        customerId: DEMO.acmeCustomer,
        meter: 'api_calls',
        quantity: '9',
        occurredAt: '2026-10-31T23:30:00Z',
      },
    ]);

    await new InvoiceService(db.app, events, new Metrics()).run(DEMO.acme, '2026-11');

    const { rows } = await db.pool.query<{ description: string; quantity: string }>(
      `SELECT l.description, l.quantity::text AS quantity
         FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
        WHERE i.customer_id = $1 AND l.description LIKE 'Usage:%'`,
      [DEMO.acmeCustomer],
    );
    expect(rows).toEqual([{ description: 'Usage: api_calls', quantity: '5' }]);
  });
});
