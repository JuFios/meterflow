import { Pool } from 'pg';
import { Db } from '../../src/db';
import { ADMIN_URL, TestDatabase, asDb, createTestDatabase, processTimeZone } from './support/test-db';

describe('integration test harness', () => {
  it('creates an isolated database per call', async () => {
    const a = await createTestDatabase();
    const b = await createTestDatabase();
    try {
      await a.pool.query('CREATE TABLE marker (id int)');
      const inA = await a.pool.query("SELECT to_regclass('public.marker') AS r");
      const inB = await b.pool.query("SELECT to_regclass('public.marker') AS r");
      expect(inA.rows[0].r).not.toBeNull();
      expect(inB.rows[0].r).toBeNull();
    } finally {
      await a.drop();
      await b.drop();
    }
  });

  it('can create databases in parallel', async () => {
    const dbs = await Promise.all([createTestDatabase(), createTestDatabase(), createTestDatabase()]);
    try {
      expect(new Set(dbs.map((d) => d.name)).size).toBe(3);
      for (const d of dbs) {
        const res = await d.pool.query('SELECT 1 AS one');
        expect(res.rows[0].one).toBe(1);
      }
    } finally {
      await Promise.all(dbs.map((d) => d.drop()));
    }
  });

  it('sets the session time zone to the process time zone', async () => {
    const db = await createTestDatabase();
    try {
      const res = await db.pool.query('SHOW TimeZone');
      expect(res.rows[0].TimeZone).toBe(processTimeZone());
    } finally {
      await db.drop();
    }
  });

  it('drop removes the database and is idempotent', async () => {
    const db: TestDatabase = await createTestDatabase();
    await db.drop();
    const admin = new Pool({ connectionString: ADMIN_URL, max: 1 });
    try {
      const res = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [db.name]);
      expect(res.rows).toHaveLength(0);
    } finally {
      await admin.end();
    }
    await expect(db.drop()).resolves.toBeUndefined();
  });

  it('asDb exposes the pool through the Db type', async () => {
    const db = await createTestDatabase();
    try {
      const wrapped = asDb(db.pool);
      expect(wrapped.pool).toBe(db.pool);
      expect(wrapped).toBeInstanceOf(Db);
    } finally {
      await db.drop();
    }
  });
});
