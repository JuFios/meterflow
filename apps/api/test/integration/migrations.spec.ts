import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client, Pool } from 'pg';
import { MIGRATION_LOCK_KEY, loadMigrations, migrate } from '../../src/migrations/runner';
import { TestDatabase, createTestDatabase } from './support/test-db';

describe('migrate', () => {
  const dirs: string[] = [];
  let db: TestDatabase;

  function makeDir(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-mig-'));
    dirs.push(dir);
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), content);
    }
    return dir;
  }

  async function tableExists(name: string): Promise<boolean> {
    const res = await db.pool.query('SELECT to_regclass($1) AS r', [`public.${name}`]);
    return res.rows[0].r !== null;
  }

  async function recordedVersions(): Promise<number[]> {
    const res = await db.pool.query('SELECT version FROM schema_migrations ORDER BY version');
    return res.rows.map((r) => r.version);
  }

  const FILE_A = '0001_create_a.sql';
  const FILE_B = '0002_create_b.sql';
  const SQL_A = 'CREATE TABLE a (id int);';
  const SQL_B = 'CREATE TABLE b (a_id int); INSERT INTO a VALUES (1);';

  beforeEach(async () => {
    db = await createTestDatabase({ migrated: false });
  });

  afterEach(async () => {
    await db.drop();
  });

  afterAll(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it('applies pending migrations in order and records them', async () => {
    const dir = makeDir({ [FILE_A]: SQL_A, [FILE_B]: SQL_B });
    const result = await migrate(db.pool, { dir });
    expect(result).toEqual({ applied: [1, 2] });

    const rows = await db.pool.query('SELECT version, name, checksum FROM schema_migrations ORDER BY version');
    const expected = loadMigrations(dir);
    expect(rows.rows).toEqual(expected.map((m) => ({ version: m.version, name: m.name, checksum: m.checksum })));
    expect(await tableExists('a')).toBe(true);
    expect(await tableExists('b')).toBe(true);
  });

  it('is a no-op on the second run', async () => {
    const dir = makeDir({ [FILE_A]: SQL_A, [FILE_B]: SQL_B });
    await migrate(db.pool, { dir });
    expect(await migrate(db.pool, { dir })).toEqual({ applied: [] });
    expect(await recordedVersions()).toEqual([1, 2]);
  });

  it('refuses a migration edited after it was applied', async () => {
    const dir = makeDir({ [FILE_A]: SQL_A, [FILE_B]: SQL_B });
    await migrate(db.pool, { dir });
    fs.writeFileSync(path.join(dir, FILE_A), 'CREATE TABLE a (id int, extra int);');
    fs.writeFileSync(path.join(dir, '0003_create_c.sql'), 'CREATE TABLE c (id int);');

    await expect(migrate(db.pool, { dir })).rejects.toThrow(/0001_create_a\.sql.*checksum/);
    expect(await tableExists('c')).toBe(false);
    expect(await recordedVersions()).toEqual([1, 2]);
  });

  it('refuses when an applied migration file is missing', async () => {
    const dir = makeDir({ [FILE_A]: SQL_A, [FILE_B]: SQL_B });
    await migrate(db.pool, { dir });
    fs.rmSync(path.join(dir, FILE_B));
    await expect(migrate(db.pool, { dir })).rejects.toThrow('0002_create_b');
  });

  it('refuses a new migration older than the latest applied', async () => {
    const dir = makeDir({ [FILE_A]: SQL_A, '0003_create_c.sql': 'CREATE TABLE c (id int);' });
    await migrate(db.pool, { dir });
    fs.writeFileSync(path.join(dir, FILE_B), SQL_B);
    await expect(migrate(db.pool, { dir })).rejects.toThrow('0002');
    expect(await tableExists('b')).toBe(false);
  });

  it('rolls back a failing migration completely', async () => {
    const dir = makeDir({
      [FILE_A]: SQL_A,
      [FILE_B]: 'CREATE TABLE b (id int); SELECT * FROM no_such_table;',
    });
    await expect(migrate(db.pool, { dir })).rejects.toThrow('0002');
    expect(await tableExists('b')).toBe(false);
    expect(await recordedVersions()).toEqual([1]);

    fs.writeFileSync(path.join(dir, FILE_B), SQL_B);
    expect(await migrate(db.pool, { dir })).toEqual({ applied: [2] });
    expect(await recordedVersions()).toEqual([1, 2]);
  });

  it('applies each migration once under concurrent runs', async () => {
    const dir = makeDir({ [FILE_A]: `${SQL_A} SELECT pg_sleep(0.3);`, [FILE_B]: SQL_B });
    const pools = [1, 2, 3].map(() => new Pool({ connectionString: db.url, max: 2 }));
    try {
      const results = await Promise.all(pools.map((p) => migrate(p, { dir })));
      const applied = results.flatMap((r) => r.applied).sort((x, y) => x - y);
      expect(applied).toEqual([1, 2]);
      const count = await db.pool.query('SELECT count(*)::int AS n FROM schema_migrations');
      expect(count.rows[0].n).toBe(2);
    } finally {
      await Promise.all(pools.map((p) => p.end()));
    }
  });

  it('logs while it waits for a lock held by another run', async () => {
    const dir = makeDir({ [FILE_A]: SQL_A });
    const holder = new Client({ connectionString: db.url });
    await holder.connect();
    try {
      await holder.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_LOCK_KEY]);
      const messages: string[] = [];
      let markWaiting!: () => void;
      const waiting = new Promise<void>((resolve) => (markWaiting = resolve));
      const run = migrate(db.pool, {
        dir,
        log: (m) => {
          messages.push(m);
          if (m.startsWith('waiting')) markWaiting();
        },
      });
      await waiting;
      expect(await tableExists('a')).toBe(false);
      await holder.query('SELECT pg_advisory_unlock($1::bigint)', [MIGRATION_LOCK_KEY]);
      expect(await run).toEqual({ applied: [1] });
      expect(messages).toEqual(['waiting for the migration lock held by another run', `applied ${FILE_A}`]);
    } finally {
      await holder.end();
    }
  });

  it('passes each applied file name to log', async () => {
    const dir = makeDir({ [FILE_A]: SQL_A, [FILE_B]: SQL_B });
    const log = jest.fn();
    await migrate(db.pool, { dir, log });
    expect(log.mock.calls.map((c) => c[0])).toEqual([`applied ${FILE_A}`, `applied ${FILE_B}`]);
  });

  const FILE_C = '0003_create_c.sql';
  const SQL_C = 'CREATE TABLE c (id int);';

  it('runs a hook right before its migration and only while it is pending', async () => {
    const dir = makeDir({ [FILE_A]: SQL_A, [FILE_B]: SQL_B, [FILE_C]: SQL_C });
    const seen: Array<number | null> = [];
    const before = {
      2: async (pool: Pool) => {
        const res = await pool.query('SELECT max(version)::int AS v FROM schema_migrations');
        seen.push(res.rows[0].v);
      },
    };
    await migrate(db.pool, { dir, before });
    expect(seen).toEqual([1]);
    expect(await recordedVersions()).toEqual([1, 2, 3]);

    await migrate(db.pool, { dir, before });
    expect(seen).toEqual([1]);
  });

  it('a failing hook stops the run before its migration', async () => {
    const dir = makeDir({ [FILE_A]: SQL_A, [FILE_B]: SQL_B, [FILE_C]: SQL_C });
    const failing = {
      2: async () => {
        throw new Error('not ready');
      },
    };
    await expect(migrate(db.pool, { dir, before: failing })).rejects.toThrow(/Preparing migration 0002.*not ready/);
    expect(await recordedVersions()).toEqual([1]);

    const result = await migrate(db.pool, { dir, before: { 2: async () => undefined } });
    expect(result).toEqual({ applied: [2, 3] });
    expect(await recordedVersions()).toEqual([1, 2, 3]);
  });
});
