import * as fs from 'fs';
import { migrate } from '../../src/migrations/runner';
import { DEMO, seedDemo } from '../../src/seed';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase } from './support/test-db';

function insertEvent(db: TestDatabase, meter: string, key: string) {
  return db.pool.query(
    `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
     VALUES ($1, $2, $3, $4, 1, '2026-11-01T00:00:00Z')`,
    [DEMO.acme, key, DEMO.acmeCustomer, meter],
  );
}

async function meterKeys(db: TestDatabase): Promise<string[]> {
  const { rows } = await db.pool.query<{ key: string }>(
    'SELECT key FROM meters WHERE tenant_id = $1 ORDER BY key',
    [DEMO.acme],
  );
  return rows.map((r) => r.key);
}

describe('migration 0008: meter catalog', () => {
  let db: TestDatabase;
  let dir: string | undefined;

  beforeEach(async () => {
    db = await createTestDatabase({ migrated: false });
    dir = migrationsDirUpTo(7);
    await migrate(db.pool, { dir });
    await seedDemo(db.pool);
  });

  afterEach(async () => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    await db.drop();
  });

  it('catalogues plan meters and the meters of stored events', async () => {
    await insertEvent(db, 'legacy_meter', 'legacy');

    await migrate(db.pool);

    expect(await meterKeys(db)).toEqual(expect.arrayContaining(['api_calls', 'storage_gb', 'legacy_meter']));
    const { rows } = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM usage_events WHERE idempotency_key = 'legacy'`,
    );
    expect(rows[0].n).toBe(1);
  });

  it('refuses an event whose meter is not catalogued', async () => {
    await migrate(db.pool);

    await expect(insertEvent(db, 'nowhere', 'nowhere-key')).rejects.toMatchObject({ code: '23503' });
  });

  it('catalogues the meters of a plan inserted later', async () => {
    await migrate(db.pool);

    const definition = {
      id: 'pro',
      name: 'Pro',
      baseCents: 0,
      meters: { gpu_minutes: { model: 'per_unit', unitPrice: '0.5' } },
    };
    await db.pool.query('INSERT INTO plans (tenant_id, id, definition) VALUES ($1, $2, $3)', [
      DEMO.acme,
      'pro',
      JSON.stringify(definition),
    ]);

    expect(await meterKeys(db)).toContain('gpu_minutes');
  });
});
