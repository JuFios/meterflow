import { EventsService } from '../../src/events.service';
import { DEMO, seedDemo } from '../../src/seed';
import { TestDatabase, asDb, createTestDatabase } from './support/test-db';

const utc = (iso: string) => new Date(`${iso}T00:00:00Z`);

describe('billing period boundaries', () => {
  let db: TestDatabase;
  let events: EventsService;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    events = new EventsService(asDb(db.pool));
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
        quantity: 7,
        occurredAt: '2026-12-01T00:00:00Z',
      },
    ]);

    const november = await events.usage(DEMO.acme, DEMO.acmeCustomer, utc('2026-11-01'), utc('2026-12-01'));
    const december = await events.usage(DEMO.acme, DEMO.acmeCustomer, utc('2026-12-01'), utc('2027-01-01'));

    expect(november).toEqual({});
    expect(december).toEqual({ api_calls: '7' });
  });
});
