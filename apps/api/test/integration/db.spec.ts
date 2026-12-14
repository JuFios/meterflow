import { randomBytes } from 'crypto';
import { Pool } from 'pg';
import { parseApiKey } from '../../src/api-key';
import { Db, assertRowSecurityApplies, connectFromEnv, inTenantTransaction } from '../../src/db';
import { WorkerDb } from '../../src/worker-db';
import { DEMO, DEMO_KEYS, seedDemo } from '../../src/seed';
import { TestDatabase, createTestDatabase, roleUrl } from './support/test-db';

describe('tenant-scoped database access', () => {
  let db: TestDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
  });

  afterEach(async () => {
    await db.drop();
  });

  function singleConnection(): { pool: Pool; scoped: Db } {
    const pool = new Pool({ connectionString: roleUrl(db.name, 'app'), max: 1 });
    return { pool, scoped: new Db(pool) };
  }

  it('a tenant setting does not survive on a pooled connection after a failed transaction', async () => {
    const { pool, scoped } = singleConnection();
    try {
      await expect(
        scoped.withTenant(DEMO.acme, async (q) => {
          await q.query('SELECT 1');
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      const setting = await pool.query<{ t: string | null }>(`SELECT current_setting('app.tenant_id', true) AS t`);
      expect(setting.rows[0].t || null).toBeNull();
      const customers = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM customers');
      expect(customers.rows[0].n).toBe(0);
    } finally {
      await scoped.close();
    }
  });

  it('each transaction sees only its own tenant on a reused connection', async () => {
    const { pool, scoped } = singleConnection();
    try {
      const acme = await scoped.withTenant(DEMO.acme, (q) => q.query('SELECT tenant_id FROM customers'));
      expect(acme.rows.length).toBeGreaterThan(0);
      expect(new Set(acme.rows.map((r) => r.tenant_id))).toEqual(new Set([DEMO.acme]));
      const globex = await scoped.withTenant(DEMO.globex, (q) => q.query('SELECT tenant_id FROM customers'));
      expect(globex.rows.length).toBeGreaterThan(0);
      expect(new Set(globex.rows.map((r) => r.tenant_id))).toEqual(new Set([DEMO.globex]));
      const bare = await pool.query('SELECT tenant_id FROM customers');
      expect(bare.rows).toHaveLength(0);
    } finally {
      await scoped.close();
    }
  });

  it('rejects a tenant id that is not a UUID before running SQL', async () => {
    const pool = { connect: jest.fn(), query: jest.fn() };
    const scoped = new Db(pool as never);
    const fn = jest.fn();
    for (const bad of ['not-a-uuid', '', "x' OR true"]) {
      await expect(scoped.withTenant(bad, fn)).rejects.toThrow();
    }
    expect(pool.connect).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();
    expect(fn).not.toHaveBeenCalled();
  });

  it('runs a read-only snapshot transaction at repeatable read', async () => {
    const { scoped } = singleConnection();
    try {
      await scoped.withTenant(
        DEMO.acme,
        async (q) => {
          const level = await q.query(`SELECT current_setting('transaction_isolation') AS v`);
          expect(level.rows[0].v).toBe('repeatable read');
          const readOnly = await q.query(`SELECT current_setting('transaction_read_only') AS v`);
          expect(readOnly.rows[0].v).toBe('on');
          await expect(
            q.query(`INSERT INTO customers (id, tenant_id, name) VALUES (gen_random_uuid(), $1, 'Ghost')`, [DEMO.acme]),
          ).rejects.toMatchObject({ code: '25006' });
        },
        { readOnlySnapshot: true },
      );
    } finally {
      await scoped.close();
    }
  });

  it('rolls back and rethrows when the callback throws', async () => {
    const id = '00000000-0000-4000-8000-00000000a0ff';
    await expect(
      db.app.withTenant(DEMO.acme, async (q) => {
        await q.query(`INSERT INTO customers (id, tenant_id, name) VALUES ($1, $2, 'Ghost')`, [id, DEMO.acme]);
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    const { rows } = await db.pool.query('SELECT 1 FROM customers WHERE id = $1', [id]);
    expect(rows).toHaveLength(0);
  });

  it('looks up an active key of any tenant without a tenant scope', async () => {
    const found = await db.app.lookupApiKey(parseApiKey(DEMO_KEYS.globex)!.id);
    expect(found?.tenantId).toBe(DEMO.globex);
    expect(found?.secretHash).toEqual(parseApiKey(DEMO_KEYS.globex)!.secretHash);
    await expect(db.app.lookupApiKey('ffffffffffff0000')).resolves.toBeNull();
  });

  it('refuses a connection whose role bypasses row-level security', async () => {
    const owner = new Pool({ connectionString: db.url, max: 1 });
    const app = new Pool({ connectionString: roleUrl(db.name, 'app'), max: 1 });
    try {
      await expect(assertRowSecurityApplies(owner, 'DATABASE_URL')).rejects.toThrow(
        'DATABASE_URL connects as a role that bypasses row-level security',
      );
      await expect(assertRowSecurityApplies(app, 'DATABASE_URL')).resolves.toBeUndefined();
    } finally {
      await owner.end();
      await app.end();
    }
  });

  it('refuses a role that can switch to a role bypassing row-level security', async () => {
    const owner = new Pool({ connectionString: db.url, max: 1 });
    const suffix = randomBytes(4).toString('hex');
    const bypass = `mf_test_bypass_${suffix}`;
    const member = `mf_test_member_${suffix}`;
    const plain = `mf_test_plain_${suffix}`;
    try {
      await owner.query(`CREATE ROLE "${bypass}" NOLOGIN BYPASSRLS`);
      await owner.query(`CREATE ROLE "${member}" NOLOGIN`);
      await owner.query(`CREATE ROLE "${plain}" NOLOGIN`);
      await owner.query(`GRANT "${bypass}" TO "${member}"`);
      // One connection: SET ROLE changes current_user exactly as a login as that role would.
      await owner.query(`SET ROLE "${member}"`);
      await expect(assertRowSecurityApplies(owner, 'DATABASE_URL')).rejects.toThrow('bypasses row-level security');
      await owner.query(`SET ROLE "${plain}"`);
      await expect(assertRowSecurityApplies(owner, 'DATABASE_URL')).resolves.toBeUndefined();
    } finally {
      await owner.query('RESET ROLE');
      for (const role of [member, plain, bypass]) await owner.query(`DROP ROLE IF EXISTS "${role}"`);
      await owner.end();
    }
  });

  it('the API connection refuses the schema owner at start-up', async () => {
    const previous = process.env.DATABASE_URL;
    try {
      process.env.DATABASE_URL = db.url;
      await expect(Db.connect()).rejects.toThrow('bypasses row-level security');
      process.env.DATABASE_URL = roleUrl(db.name, 'app');
      const scoped = await Db.connect();
      await scoped.close();
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  });

  describe('a connection lost inside a transaction', () => {
    // Postgres ends the session (a restart, a failover, an administrator) while the transaction is running.
    async function terminateLater(applicationName: string): Promise<void> {
      for (let i = 0; i < 100; i++) {
        const { rowCount } = await db.pool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1 AND state = 'active'`,
          [applicationName],
        );
        if (rowCount) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('the transaction never started');
    }

    it('rejects the tenant transaction instead of crashing, and the pool recovers', async () => {
      const pool = new Pool({ connectionString: roleUrl(db.name, 'app'), max: 1, application_name: 'lost-tenant' });
      try {
        const running = inTenantTransaction(pool, DEMO.acme, (q) => q.query('SELECT pg_sleep(10)'));
        await terminateLater('lost-tenant');
        await expect(running).rejects.toThrow();
        const again = await inTenantTransaction(pool, DEMO.acme, (q) => q.query<{ one: number }>('SELECT 1 AS one'));
        expect(again.rows[0].one).toBe(1);
      } finally {
        await pool.end();
      }
    });

    it('rejects the worker transaction instead of crashing, and the pool recovers', async () => {
      const pool = new Pool({ connectionString: roleUrl(db.name, 'worker'), max: 1, application_name: 'lost-worker' });
      const workerDb = new WorkerDb(pool);
      try {
        const running = workerDb.transaction((q) => q.query('SELECT pg_sleep(10)'));
        await terminateLater('lost-worker');
        await expect(running).rejects.toThrow();
        const again = await workerDb.transaction((q) => q.query<{ one: number }>('SELECT 1 AS one'));
        expect(again.rows[0].one).toBe(1);
      } finally {
        await workerDb.close();
      }
    });
  });

  describe('service pools', () => {
    const variable = 'METERFLOW_TEST_SERVICE_URL';

    afterEach(async () => {
      delete process.env[variable];
      await db.pool.query(`ALTER DATABASE "${db.name}" RESET default_transaction_isolation`);
    });

    async function sessionSettings(
      url: string,
    ): Promise<{ isolation: string; timeZone: string; statementTimeout: string; idleTimeout: string; jit: string }> {
      process.env[variable] = url;
      const pool = await connectFromEnv(variable, 1);
      try {
        const { rows } = await pool.query<{
          isolation: string;
          time_zone: string;
          statement: string;
          idle: string;
          jit: string;
        }>(
          `SELECT current_setting('transaction_isolation') AS isolation, current_setting('TimeZone') AS time_zone,
                  current_setting('statement_timeout') AS statement,
                  current_setting('idle_in_transaction_session_timeout') AS idle, current_setting('jit') AS jit`,
        );
        return {
          isolation: rows[0].isolation,
          timeZone: rows[0].time_zone,
          statementTimeout: rows[0].statement,
          idleTimeout: rows[0].idle,
          jit: rows[0].jit,
        };
      } finally {
        await pool.end();
      }
    }

    it('run single statements at read committed when the database default is serializable', async () => {
      await db.pool.query(`ALTER DATABASE "${db.name}" SET default_transaction_isolation = 'serializable'`);
      const { isolation } = await sessionSettings(roleUrl(db.name, 'worker'));
      expect(isolation).toBe('read committed');
    });

    it('refuse a value that is not a URL without echoing it', async () => {
      process.env[variable] = 'host=localhost password=s3cret-value';
      const failure = connectFromEnv(variable, 1);
      await expect(failure).rejects.toThrow(`${variable} must be a postgres:// URL`);
      await expect(failure).rejects.not.toThrow(/s3cret-value/);
    });

    it('keep the options of the connection URL', async () => {
      await db.pool.query(`ALTER DATABASE "${db.name}" SET default_transaction_isolation = 'serializable'`);
      const url = new URL(roleUrl(db.name, 'worker'));
      url.searchParams.set('options', '-c TimeZone=Asia/Kathmandu');
      expect(await sessionSettings(url.toString())).toMatchObject({
        isolation: 'read committed',
        timeZone: 'Asia/Kathmandu',
      });
    });

    it('bound how long a statement runs and a transaction stays idle', async () => {
      const settings = await sessionSettings(roleUrl(db.name, 'app'));
      expect(settings).toMatchObject({ statementTimeout: '30s', idleTimeout: '1min' });
    });

    // Postgres compiles a plan with JIT once its estimate passes jit_above_cost, which the planner's estimates for large
    // tables reach; for these short statements the compiling took longer than the running.
    it('plan statements without JIT compilation', async () => {
      expect(await sessionSettings(roleUrl(db.name, 'app'))).toMatchObject({ jit: 'off' });
      expect(await sessionSettings(roleUrl(db.name, 'worker'))).toMatchObject({ jit: 'off' });
    });

    it('let the connection URL turn JIT back on', async () => {
      const url = new URL(roleUrl(db.name, 'app'));
      url.searchParams.set('options', '-c jit=on');
      expect(await sessionSettings(url.toString())).toMatchObject({ jit: 'on' });
    });

    it('let the connection URL change the time limits but not the isolation level', async () => {
      const url = new URL(roleUrl(db.name, 'worker'));
      url.searchParams.set(
        'options',
        '-c statement_timeout=2min -c idle_in_transaction_session_timeout=5min -c default_transaction_isolation=serializable',
      );
      expect(await sessionSettings(url.toString())).toMatchObject({
        isolation: 'read committed',
        statementTimeout: '2min',
        idleTimeout: '5min',
      });
    });
  });
});
