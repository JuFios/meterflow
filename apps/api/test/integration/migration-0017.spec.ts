import * as fs from 'fs';
import { migrate } from '../../src/migrations/runner';
import { DEMO, seedDemo } from '../../src/seed';
import { DEAD_SWEEP_SQL, DELIVERY_ERROR_CODES } from '../../src/webhook-dispatcher';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase } from './support/test-db';

describe('migration 0017: attempt log and dead deliveries', () => {
  let db: TestDatabase;
  let deliveryId: string;
  const dirs: string[] = [];

  beforeEach(async () => {
    db = await createTestDatabase({ migrated: false });
    const dir = migrationsDirUpTo(17);
    dirs.push(dir);
    await migrate(db.pool, { dir });
    await seedDemo(db.pool);
    await db.pool.query(`INSERT INTO webhook_endpoints (tenant_id, url) VALUES ($1, 'http://127.0.0.1:9/a')`, [
      DEMO.acme,
    ]);
    await db.pool.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.issued', '{}')`, [
      DEMO.acme,
    ]);
    const { rows } = await db.pool.query<{ id: string }>('SELECT id FROM webhook_deliveries');
    deliveryId = String(rows[0].id);
  });

  afterEach(async () => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
    await db.drop();
  });

  const insertAttempt = (httpStatus: number | null, error: string | null) =>
    db.pool.query(
      `INSERT INTO webhook_attempts (tenant_id, delivery_id, started_at, duration_ms, http_status, error)
       VALUES ($1, $2, now(), 5, $3, $4)`,
      [DEMO.acme, deliveryId, httpStatus, error],
    );

  it('refuses an attempt with an error outside the code list', async () => {
    await expect(insertAttempt(null, 'ECONNREFUSED http://x/?token=1')).rejects.toMatchObject({
      code: '23514',
      constraint: 'webhook_attempts_error_check',
    });
  });

  it('refuses a successful attempt without an http status', async () => {
    await expect(insertAttempt(null, null)).rejects.toMatchObject({
      code: '23514',
      constraint: 'webhook_attempts_outcome_check',
    });
  });

  it('accepts valid attempts', async () => {
    await insertAttempt(200, null);
    await insertAttempt(500, 'http_status');
    await insertAttempt(null, 'timeout');
    expect((await db.pool.query('SELECT 1 FROM webhook_attempts')).rowCount).toBe(3);
  });

  it('accepts invalid_response without a status', async () => {
    await insertAttempt(null, 'invalid_response');
    await expect(insertAttempt(999, 'invalid_response')).rejects.toMatchObject({ code: '23514' });
  });

  it('the sweep for dead deliveries reads an index of leased deliveries, not every pending one', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      const { rows } = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${DEAD_SWEEP_SQL}`, [15]);
      expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toContain('webhook_deliveries_leased_idx');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it("the API role cannot read a delivery's lease", async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE meterflow_app');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [DEMO.acme]);
      for (const column of ['lease_token', 'lease_expires_at']) {
        await client.query('SAVEPOINT s');
        await expect(client.query(`SELECT ${column} FROM webhook_deliveries`)).rejects.toMatchObject({ code: '42501' });
        await client.query('ROLLBACK TO SAVEPOINT s');
      }
      const { rows } = await client.query('SELECT id, status, last_error, http_status FROM webhook_deliveries');
      expect(rows).toHaveLength(1);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  // The dispatcher's codes and the database's lists must not drift apart: a code the dispatcher records but a CHECK
  // does not list makes every attempt that ends with it fail to record.
  it.each(['webhook_attempts_error_check', 'webhook_deliveries_last_error_check'])(
    '%s lists exactly the codes the dispatcher records',
    async (constraint) => {
      const { rows } = await db.pool.query<{ def: string }>(
        'SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1',
        [constraint],
      );
      expect(rows).toHaveLength(1);
      const listed = [...rows[0].def.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]).sort();
      expect(listed).toEqual([...DELIVERY_ERROR_CODES].sort());
    },
  );

  it.each([...DELIVERY_ERROR_CODES])('records %s on an attempt and as the last error', async (code) => {
    await insertAttempt(code === 'http_status' ? 503 : null, code);
    await db.pool.query('UPDATE webhook_deliveries SET last_error = $1', [code]);
  });

  it('refuses a last error that is not a code', async () => {
    await expect(
      db.pool.query(`UPDATE webhook_deliveries SET last_error = 'connect ECONNREFUSED 10.0.0.5:443'`),
    ).rejects.toMatchObject({ code: '23514', constraint: 'webhook_deliveries_last_error_check' });
  });

  // The shape of the deliveries list filtered by status (WebhookDeliveriesService.list).
  it('lists a status newest first from an index, without reading other statuses', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      const { rows } = await client.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT d.id FROM webhook_deliveries d
          WHERE d.tenant_id = $1 AND d.status = $2 ORDER BY d.id DESC LIMIT 50`,
        [DEMO.acme, 'dead'],
      );
      expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toContain('webhook_deliveries_status_idx');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('accepts the status dead', async () => {
    await db.pool.query(`UPDATE webhook_deliveries SET status = 'dead'`);
    const { rows } = await db.pool.query('SELECT status FROM webhook_deliveries');
    expect(rows).toEqual([{ status: 'dead' }]);
  });
});
