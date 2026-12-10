import { Pool } from 'pg';
import { DEMO } from '../../src/seed';
import { onFreePort } from './support/net';
import { ADMIN_URL, TestDatabase, createTestDatabase, processTimeZone } from './support/test-db';

describe('integration test harness', () => {
  it('chooses another port when the chosen one was taken before the server listened', async () => {
    const tried: number[] = [];
    const { port, value } = await onFreePort(async (free) => {
      tried.push(free);
      if (tried.length === 1) throw new Error(`listen EADDRINUSE: address already in use 0.0.0.0:${free}`);
      return 'started';
    });
    expect(tried).toHaveLength(2);
    expect(port).toBe(tried[1]);
    expect(value).toBe('started');
    await expect(
      onFreePort(async () => {
        throw new Error('something else');
      }),
    ).rejects.toThrow('something else');
  });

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

  it('gives each test database application and worker connections that run as their roles', async () => {
    const db = await createTestDatabase();
    try {
      const app = await db.app.withTenant(DEMO.acme, (q) => q.query('SELECT current_user'));
      expect(app.rows[0].current_user).toBe('meterflow_app');
      const worker = await db.worker.queue('SELECT current_user');
      expect(worker.rows[0].current_user).toBe('meterflow_worker');
    } finally {
      await db.drop();
    }
  });
});
