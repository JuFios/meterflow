import { Metrics } from '../../src/metrics';
import type { Db, Queryable } from '../../src/db';
import { EventsService } from '../../src/events.service';
import { InvoiceService } from '../../src/invoice.service';
import { DEMO, seedDemo } from '../../src/seed';
import { TestDatabase, createTestDatabase } from './support/test-db';

/** One node of a plan from `EXPLAIN (FORMAT JSON)`. */
interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: PlanNode[];
}

interface Explained {
  /** Every node of the plan that reads a table, whether it ran or not. */
  scans: { nodeType: string; relation: string }[];
  /** Shared buffers the statement touched while executing (hit + read); 0 when it was only planned. */
  buffers: number;
}

const OTHER_CUSTOMERS_PER_TENANT = 100;
const MONTHS = 10;
const LINES_PER_INVOICE = 3;

function scansOf(node: PlanNode, out: Explained['scans'] = []): Explained['scans'] {
  if (node['Relation Name'] !== undefined) out.push({ nodeType: node['Node Type'], relation: node['Relation Name'] });
  for (const child of node.Plans ?? []) scansOf(child, out);
  return out;
}

describe('invoice line reads', () => {
  let db: TestDatabase;
  let regularId: string;

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    const run = await new InvoiceService(db.app, new EventsService(db.app), new Metrics()).run(DEMO.acme, '2026-11');
    regularId = String(run.invoiceIds[0]);
    // Draft invoices of many other customers of both tenants, each with a few lines: 2,000 invoices, 6,000 lines.
    for (const tenantId of [DEMO.acme, DEMO.globex]) {
      await db.pool.query(
        `INSERT INTO customers (id, tenant_id, name)
         SELECT md5($1 || '-lines-' || n)::uuid, $1::uuid, 'lines-' || n FROM generate_series(1, $2::int) AS n`,
        [tenantId, OTHER_CUSTOMERS_PER_TENANT],
      );
      await db.pool.query(
        `INSERT INTO invoices (tenant_id, customer_id, period_start, period_end, total_cents, status)
         SELECT $1::uuid, md5($1 || '-lines-' || n)::uuid,
                (timestamp '2025-01-01' + m * interval '1 month') AT TIME ZONE 'UTC',
                (timestamp '2025-01-01' + (m + 1) * interval '1 month') AT TIME ZONE 'UTC', 300, 'draft'
           FROM generate_series(1, $2::int) AS n, generate_series(0, $3::int - 1) AS m`,
        [tenantId, OTHER_CUSTOMERS_PER_TENANT, MONTHS],
      );
    }
    await db.pool.query(
      `INSERT INTO invoice_lines (tenant_id, invoice_id, kind, description, quantity, amount_cents)
       SELECT i.tenant_id, i.id, 'base', 'line ' || k, 1, 100
         FROM invoices i, generate_series(1, $1::int) AS k
        WHERE i.status = 'draft'`,
      [LINES_PER_INVOICE],
    );
    await db.pool.query('ANALYZE invoices, invoice_lines');
  });

  afterAll(async () => {
    await db.drop();
  });

  /**
   * A Db whose transactions are the application role's, scoped as the service asks, with every statement that starts
   * with `prefix` also explained before it runs: under ANALYZE for a read, planned only for a write.
   */
  function explaining(prefix: RegExp, plans: Explained[]): Db {
    return {
      withTenant: (tenantId: string, fn: (q: Queryable) => Promise<unknown>, opts?: { readOnlySnapshot?: boolean }) =>
        db.app.withTenant(
          tenantId,
          (q) =>
            fn({
              query: (async (text: string, params?: unknown[]) => {
                if (prefix.test(text.trim())) {
                  const options = /^\s*SELECT/i.test(text) ? 'ANALYZE, BUFFERS, FORMAT JSON' : 'FORMAT JSON';
                  const { rows } = await q.query<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
                    `EXPLAIN (${options}) ${text}`,
                    params,
                  );
                  const plan = rows[0]['QUERY PLAN'][0].Plan;
                  plans.push({
                    scans: scansOf(plan),
                    buffers: (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0),
                  });
                }
                return q.query(text, params);
              }) as Queryable['query'],
            }),
          opts,
        ),
    } as unknown as Db;
  }

  it("reads an invoice's lines through an index, however many lines other invoices have", async () => {
    const plans: Explained[] = [];
    const service = new InvoiceService(explaining(/^SELECT kind, description/, plans), null as never, new Metrics());

    const invoice = (await service.get(DEMO.acme, regularId)) as { lines: { kind: string }[] };
    expect(invoice.lines.map((l) => l.kind)).toEqual(['base']);

    expect(plans).toHaveLength(1);
    expect(plans[0].scans.filter((s) => s.relation === 'invoice_lines' && s.nodeType === 'Seq Scan')).toEqual([]);
    expect(plans[0].buffers).toBeLessThan(20);
  });

  it("replaces a draft's lines on a rerun through an index", async () => {
    const plans: Explained[] = [];
    const events = new EventsService(db.app);
    const service = new InvoiceService(explaining(/^DELETE FROM invoice_lines/, plans), events, new Metrics());
    const { rows } = await db.pool.query<{ month: string }>(`SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM') AS month`);

    // The month is still running, so both runs write a draft and replace its lines. Should the month end between them,
    // the second finds the invoice issued and deletes nothing; the first one's statement is planned either way.
    await service.run(DEMO.acme, rows[0].month);
    await service.run(DEMO.acme, rows[0].month);

    expect(plans.length).toBeGreaterThanOrEqual(1);
    for (const plan of plans) {
      expect(plan.scans.filter((s) => s.relation === 'invoice_lines' && s.nodeType === 'Seq Scan')).toEqual([]);
    }
  });
});
