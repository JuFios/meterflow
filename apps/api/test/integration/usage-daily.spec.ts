import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

interface DailyRow {
  tenant_id: string;
  customer_id: string;
  meter: string;
  day: string;
  quantity: string;
  event_count: string;
}

function event(idempotencyKey: string, overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey,
    customerId: DEMO.acmeCustomer,
    meter: 'api_calls',
    quantity: '1.5',
    occurredAt: '2026-11-02T10:00:00Z',
    ...overrides,
  };
}

const ROW_COLUMNS = `tenant_id, customer_id, meter, to_char(day, 'YYYY-MM-DD') AS day, trim_scale(quantity)::text AS quantity,
                     event_count::text AS event_count`;

async function aggregates(db: TestDatabase): Promise<DailyRow[]> {
  const { rows } = await db.pool.query<DailyRow>(
    `SELECT ${ROW_COLUMNS} FROM usage_daily ORDER BY tenant_id, customer_id, meter, day`,
  );
  return rows;
}

/** The aggregates as they would be computed from scratch. */
async function rawSums(db: TestDatabase): Promise<DailyRow[]> {
  const { rows } = await db.pool.query<DailyRow>(
    `SELECT ${ROW_COLUMNS}
       FROM (SELECT tenant_id, customer_id, meter, (occurred_at AT TIME ZONE 'UTC')::date AS day,
                    sum(quantity) AS quantity, count(*) AS event_count
               FROM usage_events GROUP BY 1, 2, 3, 4) s
      ORDER BY tenant_id, customer_id, meter, day`,
  );
  return rows;
}

describe('daily usage aggregates', () => {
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

  async function send(events: unknown[], key: string = DEMO_KEYS.acme) {
    const res = await api.request('POST', '/v1/events', { key, body: { events } });
    expect(res.status).toBe(200);
    return res.body;
  }

  it('match raw events after mixed batches', async () => {
    await send([event('a'), event('b', { meter: 'storage_gb', quantity: '0.000001' }), event('c', { quantity: '7' })]);
    const body = await send([
      event('a'),
      event('b', { quantity: '2' }),
      event('d', { occurredAt: '2026-11-03T00:00:00Z' }),
      event('e', { meter: 'nowhere' }),
      event('f', { quantity: '-1' }),
      event('g', { occurredAt: '2026-11-02T10:00:00' }),
    ]);
    expect(body).toMatchObject({ accepted: 1, duplicates: 1, conflicts: 1, rejected: 3 });
    await send([event('globex-1', { customerId: DEMO.globexCustomer })], DEMO_KEYS.globex);

    const expected = await rawSums(db);
    expect(await aggregates(db)).toEqual(expected);
    expect(expected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ meter: 'api_calls', day: '2026-11-02', quantity: '8.5', event_count: '2' }),
        expect.objectContaining({ meter: 'storage_gb', day: '2026-11-02', quantity: '0.000001', event_count: '1' }),
        expect.objectContaining({ meter: 'api_calls', day: '2026-11-03', quantity: '1.5', event_count: '1' }),
      ]),
    );
  });

  it('stay exact under concurrent overlapping batches', async () => {
    const days = ['2026-11-02', '2026-11-03', '2026-11-04'];
    const batches = Array.from({ length: 20 }, (_, b) =>
      Array.from({ length: 30 }, (_, i) => {
        // Keys overlap between neighbouring batches; days and meters are shared by all of them.
        const n = b * 15 + i;
        return event(`k-${n}`, {
          meter: n % 2 === 0 ? 'api_calls' : 'storage_gb',
          quantity: `${(n % 7) + 1}.25`,
          occurredAt: `${days[n % 3]}T${String(n % 24).padStart(2, '0')}:00:00Z`,
        });
      }),
    );

    const bodies = await Promise.all(batches.map((events) => send(events)));

    const accepted = bodies.reduce((sum, body) => sum + Number(body.accepted), 0);
    expect(accepted).toBe(19 * 15 + 30);
    expect(await aggregates(db)).toEqual(await rawSums(db));
    const { rows } = await db.pool.query<{ n: string }>('SELECT sum(event_count)::text AS n FROM usage_daily');
    expect(rows[0].n).toBe(String(accepted));
  });

  it('do not count a retried batch twice', async () => {
    const events = [event('r-1'), event('r-2', { quantity: '2.5' })];
    await send(events);
    const before = await aggregates(db);

    await send(events);
    await send(events);

    expect(await aggregates(db)).toEqual(before);
    expect(before).toEqual([expect.objectContaining({ day: '2026-11-02', quantity: '4', event_count: '2' })]);
  });

  it('put the last microsecond of a day and the next midnight on different days', async () => {
    await send([
      event('late', { occurredAt: '2026-11-02T23:59:59.999999Z', quantity: '1' }),
      event('midnight', { occurredAt: '2026-11-03T00:00:00Z', quantity: '2' }),
      event('offset', { occurredAt: '2026-11-03T01:30:00+02:00', quantity: '4' }),
    ]);

    expect((await aggregates(db)).map((r) => [r.day, r.quantity])).toEqual([
      ['2026-11-02', '5'],
      ['2026-11-03', '2'],
    ]);
  });

  it('are invisible to another tenant', async () => {
    await send([event('mine')]);

    const rows = await db.app.withTenant(DEMO.globex, async (c) => (await c.query('SELECT * FROM usage_daily')).rows);
    expect(rows).toEqual([]);
  });

  it("refuse a row for another tenant's customer", async () => {
    await expect(
      db.pool.query(
        `INSERT INTO usage_daily (tenant_id, customer_id, meter, day, quantity, event_count)
         VALUES ($1, $2, 'api_calls', '2026-11-02', 1, 1)`,
        [DEMO.acme, DEMO.globexCustomer],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });
});
