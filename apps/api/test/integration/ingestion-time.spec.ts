import { Pool } from 'pg';
import { Db } from '../../src/db';
import { EventsService } from '../../src/events.service';
import { DEMO, seedDemo } from '../../src/seed';
import { TestDatabase, createTestDatabase, roleUrl } from './support/test-db';

describe('ingestion and time', () => {
  let db: TestDatabase;
  const sessions: Db[] = [];

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
  });

  afterEach(async () => {
    for (const s of sessions.splice(0)) await s.close();
    await db.drop();
  });

  // Two API instances whose database sessions run in different time zones, as two servers configured differently would.
  function serviceWithSessionTimeZone(timeZone: string): EventsService {
    const session = new Db(new Pool({ connectionString: roleUrl(db.name, 'app'), options: `-c TimeZone=${timeZone}` }));
    sessions.push(session);
    return new EventsService(session);
  }

  it('does not let the database session time zone decide when an event happened', async () => {
    const naive = '2026-11-30T23:30:00';
    for (const [key, timeZone] of [
      ['tz-a', 'UTC'],
      ['tz-b', 'Pacific/Kiritimati'],
    ]) {
      await serviceWithSessionTimeZone(timeZone).ingest(DEMO.acme, [
        { idempotencyKey: key, customerId: DEMO.acmeCustomer, meter: 'api_calls', quantity: '1', occurredAt: naive },
      ]);
    }

    const { rows } = await db.pool.query<{ occurred_at: Date }>(
      `SELECT DISTINCT occurred_at FROM usage_events WHERE idempotency_key IN ('tz-a', 'tz-b')`,
    );
    // Refusing the timestamp everywhere is as environment-independent as storing the same instant everywhere.
    const instants = rows.map((r) => r.occurred_at.toISOString());
    expect(instants.length <= 1 ? 'at most one instant' : instants).toBe('at most one instant');
  });

  it('rejects occurredAt without an offset', async () => {
    const res = await new EventsService(db.app).ingest(DEMO.acme, [
      {
        idempotencyKey: 'naive',
        customerId: DEMO.acmeCustomer,
        meter: 'api_calls',
        quantity: '1',
        occurredAt: '2026-11-30T23:30:00',
      },
    ]);

    expect(res.results[0]).toMatchObject({ status: 'rejected', reason: 'invalid_occurred_at' });
    const { rows } = await db.pool.query(`SELECT 1 FROM usage_events WHERE idempotency_key = 'naive'`);
    expect(rows).toHaveLength(0);
  });
});
