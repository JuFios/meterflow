import type { Queryable } from '../../src/db';
import { EventsService } from '../../src/events.service';
import { DEMO, seedDemo } from '../../src/seed';
import { TestDatabase, createTestDatabase } from './support/test-db';

/** One node of a plan from `EXPLAIN (FORMAT JSON)`. */
interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Loops'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  'Total Cost'?: number;
  Plans?: PlanNode[];
}

interface Explained {
  /** Shared buffers the statement touched while executing (hit + read), planning excluded. */
  buffers: number;
  /** Every node of the plan that reads a table, whether it ran or not. */
  scans: { nodeType: string; relation: string; loops: number }[];
  /** The type of every node of the plan, whether it ran or not. */
  nodeTypes: string[];
  /** The planner's estimate for the whole statement, which decides on parallel workers and JIT compilation. */
  totalCost: number;
}

const OTHER_CUSTOMERS = 300;
const EVENTS_PER_OTHER_CUSTOMER = 200;

function scansOf(node: PlanNode, out: Explained['scans'] = []): Explained['scans'] {
  if (node['Relation Name'] !== undefined) {
    out.push({ nodeType: node['Node Type'], relation: node['Relation Name'], loops: node['Actual Loops'] ?? 0 });
  }
  for (const child of node.Plans ?? []) scansOf(child, out);
  return out;
}

function nodeTypesOf(node: PlanNode, out: string[] = []): string[] {
  out.push(node['Node Type']);
  for (const child of node.Plans ?? []) nodeTypesOf(child, out);
  return out;
}

describe('usage query cost', () => {
  let db: TestDatabase;
  const events = new EventsService(null as never);

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    // The customer under test has a few events: one every 3 days and 1 hour through November.
    await db.pool.query(
      `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
       SELECT $1, 'own-' || n, $2, 'api_calls', 1.5, timestamptz '2026-11-01T00:00:00Z' + n * interval '3 days 1 hour'
         FROM generate_series(0, 9) AS n`,
      [DEMO.acme, DEMO.acmeCustomer],
    );
    // On the partial days of the range: two inside it, two just outside.
    await db.pool.query(
      `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
       VALUES ($1, 'edge-in-1', $2, 'api_calls', 1.5, '2026-11-03T18:00:00Z'),
              ($1, 'edge-in-2', $2, 'api_calls', 1.5, '2026-11-20T05:59:59.999999Z'),
              ($1, 'edge-out-1', $2, 'api_calls', 1.5, '2026-11-03T11:59:59.999999Z'),
              ($1, 'edge-out-2', $2, 'api_calls', 1.5, '2026-11-20T06:00:00Z')`,
      [DEMO.acme, DEMO.acmeCustomer],
    );
    // Many other customers of the same tenant, with events spread over June to November.
    await db.pool.query(
      `INSERT INTO customers (id, tenant_id, name)
       SELECT md5('perf-' || n)::uuid, $1, 'perf-' || n FROM generate_series(1, $2::int) AS n`,
      [DEMO.acme, OTHER_CUSTOMERS],
    );
    await db.pool.query(
      `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
       SELECT $1, 'perf-' || c || '-' || e, md5('perf-' || c)::uuid, 'api_calls', 1,
              timestamptz '2026-06-01T00:00:00Z' + ((c * $3::int + e) % 183) * interval '1 day' + e * interval '7 minutes'
         FROM generate_series(1, $2::int) AS c, generate_series(1, $3::int) AS e`,
      [DEMO.acme, OTHER_CUSTOMERS, EVENTS_PER_OTHER_CUSTOMER],
    );
    await db.pool.query('ANALYZE usage_events, usage_daily');
  });

  afterAll(async () => {
    await db.drop();
  });

  /**
   * Runs the usage query exactly as the service sends it, as the application role, under EXPLAIN: the statement is
   * prefixed and sent with the same parameters, so Postgres plans it with the values bound, as it does in production.
   */
  async function explain(from: string, to: string): Promise<Explained> {
    return db.app.withTenant(DEMO.acme, async (q) => {
      let plan: PlanNode | undefined;
      const explaining: Queryable = {
        query: (async (text: string, params?: unknown[]) => {
          const { rows } = await q.query<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`,
            params,
          );
          plan = rows[0]['QUERY PLAN'][0].Plan;
          return { rows: [] };
        }) as Queryable['query'],
      };
      await events.usageIn(explaining, DEMO.acme, DEMO.acmeCustomer, from, to);
      if (plan === undefined) throw new Error('the usage query was not sent');
      return {
        buffers: (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0),
        scans: scansOf(plan),
        nodeTypes: nodeTypesOf(plan),
        totalCost: plan['Total Cost'] ?? Number.POSITIVE_INFINITY,
      };
    });
  }

  it("reads only the customer's own events for a range with partial days, however many events other customers have", async () => {
    const from = '2026-11-03T12:00:00Z';
    const to = '2026-11-20T06:00:00Z';
    const usage = await db.app.withTenant(DEMO.acme, (q) => events.usageIn(q, DEMO.acme, DEMO.acmeCustomer, from, to));
    // Six regular events (11-04T01:00 to 11-19T06:00) and the two edge events inside, none of the other customers'.
    expect(usage).toEqual({ api_calls: '12' });

    const { buffers, scans } = await explain(from, to);
    expect(scans.filter((s) => s.relation === 'usage_events' && s.nodeType === 'Seq Scan')).toEqual([]);
    expect(buffers).toBeLessThan(60);
  });

  // A whole month has no partial day, so its raw-event part must be empty. A part that is empty only because Postgres
  // folds its condition to false still costs: under row-level security the policy's condition stays, so the planner
  // puts a scan of the whole table under the false filter, and on a large table that scan's estimate makes Postgres
  // start parallel workers and compile the plan with JIT on every call, though the scan never runs.
  it('plans no table scan of usage_events for a whole-month range, not even one that never runs', async () => {
    const from = '2026-11-01T00:00:00Z';
    const to = '2026-12-01T00:00:00Z';
    const usage = await db.app.withTenant(DEMO.acme, (q) => events.usageIn(q, DEMO.acme, DEMO.acmeCustomer, from, to));
    // The ten regular events and the four edge events, all in November.
    expect(usage).toEqual({ api_calls: '21' });

    const { buffers, scans, nodeTypes, totalCost } = await explain(from, to);
    const indexScans = ['Index Scan', 'Index Only Scan', 'Bitmap Heap Scan'];
    expect(scans.filter((s) => s.relation === 'usage_events' && !indexScans.includes(s.nodeType))).toEqual([]);
    expect(nodeTypes.filter((t) => t === 'Gather' || t === 'Gather Merge')).toEqual([]);
    expect(totalCost).toBeLessThan(1000);
    expect(buffers).toBeLessThan(30);
  });
});
