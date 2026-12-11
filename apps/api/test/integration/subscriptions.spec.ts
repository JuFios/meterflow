import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

const KEY = DEMO_KEYS.acme;
const SUBSCRIPTION = `/v1/customers/${DEMO.acmeCustomer}/subscription`;
const SUBSCRIPTIONS = `/v1/customers/${DEMO.acmeCustomer}/subscriptions`;

interface Row {
  id: string;
  planId: string;
  startedAt: string;
  endedAt: string | null;
}

describe('subscription history and scheduled plan changes', () => {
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

  // A UTC midnight `days` days after today's, from the database clock; two days ahead is always beyond the margin.
  async function midnight(days: number): Promise<string> {
    const { rows } = await db.pool.query<{ d: Date }>(
      `SELECT (date_trunc('day', now() AT TIME ZONE 'UTC') + make_interval(days => $1)) AT TIME ZONE 'UTC' AS d`,
      [days],
    );
    return rows[0].d.toISOString();
  }

  const change = (planId: unknown, effectiveAt: unknown) =>
    api.request('POST', SUBSCRIPTION, { key: KEY, body: { planId, effectiveAt } });
  const cancel = (effectiveAt: unknown) => api.request('POST', `${SUBSCRIPTION}/cancel`, { key: KEY, body: { effectiveAt } });

  async function history(): Promise<Row[]> {
    const res = await api.request('GET', SUBSCRIPTIONS, { key: KEY });
    expect(res.status).toBe(200);
    return res.body as Row[];
  }

  const strip = ({ planId, startedAt, endedAt }: Row) => ({ planId, startedAt, endedAt });

  it('schedules a plan change at a future midnight', async () => {
    const d = await midnight(2);

    const res = await change('growth', d);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ planId: 'growth', startedAt: d, endedAt: null });
    expect((await history()).map(strip)).toEqual([
      { planId: 'starter', startedAt: '2026-01-01T00:00:00.000Z', endedAt: d },
      { planId: 'growth', startedAt: d, endedAt: null },
    ]);
  });

  it('refuses a change in the past, now, not at midnight, or without an offset', async () => {
    const d = await midnight(2);
    const bare = d.slice(0, 19);
    const hourLater = d.replace('T00:', 'T01:');
    const cases: unknown[] = [await midnight(-1), await midnight(0), hourLater, bare, 1767225600000, undefined];
    for (const effectiveAt of cases) {
      const res = await change('growth', effectiveAt);
      expect([effectiveAt, res.status]).toEqual([effectiveAt, 400]);
    }
    expect(await history()).toHaveLength(1);
  });

  it('refuses a planId that is not a short string', async () => {
    const d = await midnight(2);
    for (const planId of ['x'.repeat(65), '', 'a\u0000b', 5]) {
      const res = await change(planId, d);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('planId must be a string of 1 to 64 characters');
    }
    const unknown = await change('nope', d);
    expect(unknown.status).toBe(400);
    expect(unknown.body.message).toBe('unknown plan');
    expect(await history()).toHaveLength(1);
  });

  it('refuses a change that would not change the plan', async () => {
    const res = await change('starter', await midnight(2));

    expect(res.status).toBe(409);
    expect(await history()).toHaveLength(1);
  });

  it('refuses a change or a cancellation before an already scheduled change', async () => {
    const d = await midnight(2);
    expect((await change('growth', await midnight(4))).status).toBe(200);
    const before = await history();

    expect((await change('growth', d)).status).toBe(409);
    expect((await change('starter', d)).status).toBe(409);
    expect((await cancel(d)).status).toBe(409);
    expect(await history()).toEqual(before);
  });

  it('keeps a scheduled cancellation when the plan changes before it', async () => {
    const d = await midnight(2);
    const end = await midnight(7);
    expect((await cancel(end)).status).toBe(200);

    const res = await change('growth', d);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ planId: 'growth', startedAt: d, endedAt: end });
    expect((await history()).map(strip)).toEqual([
      { planId: 'starter', startedAt: '2026-01-01T00:00:00.000Z', endedAt: d },
      { planId: 'growth', startedAt: d, endedAt: end },
    ]);
  });

  it('cancels at a future midnight', async () => {
    const d = await midnight(2);

    const res = await cancel(d);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ planId: 'starter', endedAt: d });
    const again = await cancel(await midnight(3));
    expect(again.status).toBe(409);
    expect(again.body.message).toMatch(/^no subscription is active/);

    const later = await midnight(5);
    expect((await change('growth', later)).status).toBe(200);
    expect((await history()).map(strip)).toEqual([
      { planId: 'starter', startedAt: '2026-01-01T00:00:00.000Z', endedAt: d },
      { planId: 'growth', startedAt: later, endedAt: null },
    ]);
  });

  it('lets exactly one of concurrent identical plan changes win', async () => {
    const d = await midnight(2);

    const results = await Promise.all(Array.from({ length: 10 }, () => change('growth', d)));

    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const losers = results.filter((r) => r.status === 409);
    expect(losers).toHaveLength(9);
    for (const r of losers) expect(r.body.message).toBe('a subscription change is already scheduled at or after effectiveAt');
    const growth = (await history()).filter((r) => r.planId === 'growth');
    expect(growth).toHaveLength(1);
  });

  it('keeps the history consistent under concurrent changes to different days', async () => {
    const days = await Promise.all(Array.from({ length: 10 }, (_, i) => midnight(2 + i)));

    const results = await Promise.all(days.map((d, i) => change(i % 2 === 0 ? 'growth' : 'starter', d)));

    // Changes of one customer run one at a time, so a refusal is always a rule, never a lost race.
    for (const r of results) expect([200, 409]).toContain(r.status);
    for (const r of results.filter((x) => x.status === 409)) {
      expect(r.body.message).not.toBe('the subscription changed concurrently; retry');
    }
    expect(results.filter((r) => r.status === 200).length).toBeGreaterThan(0);
    const rows = await history();
    const ids = rows.map((r) => r.id);
    for (const r of results.filter((x) => x.status === 200)) expect(ids).toContain(r.body.id);
    const overlaps = await db.pool.query(
      `SELECT 1 FROM subscriptions a JOIN subscriptions b ON a.id < b.id AND a.customer_id = b.customer_id
        WHERE tstzrange(a.started_at, a.ended_at, '[)') && tstzrange(b.started_at, b.ended_at, '[)')`,
    );
    expect(overlaps.rows).toHaveLength(0);
    rows.slice(0, -1).forEach((row, i) => expect(row.endedAt).toBe(rows[i + 1].startedAt));
  });

  it('refuses overlapping subscriptions in the database', async () => {
    const insert = (startedAt: string, endedAt: string | null) =>
      db.pool.query(
        `INSERT INTO subscriptions (tenant_id, customer_id, plan_id, started_at, ended_at)
         VALUES ($1, $2, 'growth', $3, $4)`,
        [DEMO.acme, DEMO.acmeCustomer, startedAt, endedAt],
      );

    await expect(insert('2026-06-01T00:00:00Z', null)).rejects.toMatchObject({ code: '23P01' });
    await expect(insert('2026-06-01T10:00:00Z', null)).rejects.toMatchObject({ code: '23514' });
    await expect(insert('2025-06-02T00:00:00Z', '2025-06-01T00:00:00Z')).rejects.toMatchObject({ code: '23514' });
    await expect(insert('2025-06-01T00:00:00Z', '2025-06-01T00:00:00Z')).rejects.toMatchObject({ code: '23514' });
  });

  it('classifies ingestion against the scheduled history', async () => {
    const d = await midnight(2);
    expect((await cancel(d)).status).toBe(200);
    const { rows } = await db.pool.query<{ past: Date }>(`SELECT now() - interval '1 hour' AS past`);
    const event = (key: string, occurredAt: string) => ({
      idempotencyKey: key,
      customerId: DEMO.acmeCustomer,
      meter: 'api_calls',
      quantity: '1',
      occurredAt,
    });

    const res = await api.request('POST', '/v1/events', {
      key: KEY,
      body: {
        events: [
          event('sched-1', rows[0].past.toISOString()),
          event('sched-2', new Date(Date.parse(d) + 3_600_000).toISOString()),
        ],
      },
    });

    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({ status: 'accepted' });
    expect(res.body.results[1]).toMatchObject({ status: 'rejected', reason: 'occurred_at_in_future' });
  });

  it("lists the tenant's plans", async () => {
    const res = await api.request('GET', '/v1/plans', { key: KEY });

    expect(res.status).toBe(200);
    expect((res.body as { id: string }[]).map((p) => p.id)).toEqual(['growth', 'starter']);
  });
});
