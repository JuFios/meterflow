import { randomBytes } from 'crypto';
import { existsSync } from 'fs';
import { resolve } from 'path';
import { Client, Pool } from 'pg';
import { Db } from '../../../src/db';
import { WorkerDb } from '../../../src/worker-db';
import { processTimeZone } from '../../support/time-zone';

export { processTimeZone };

// Same configuration source as `npm start`: the repository's .env, if present. Variables that are
// already set in the environment (e.g. by CI) take precedence.
const ENV_FILE = resolve(__dirname, '../../../../../.env');
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

export const ADMIN_URL: string =
  process.env.TEST_DATABASE_URL ?? 'postgres://meterflow:meterflow@localhost:5432/meterflow';

// Roles are cluster-wide and every test run sets their passwords. Take them from DATABASE_URL and
// WORKER_DATABASE_URL when those name the role, so a test run keeps the logins a local API uses.
function passwordFor(variable: string, role: string): string {
  const url = process.env[variable];
  if (url) {
    try {
      const u = new URL(url);
      if (decodeURIComponent(u.username) === role && u.password) return decodeURIComponent(u.password);
    } catch {
      // Not a URL: fall back to the development password.
    }
  }
  return role;
}

// Development and test passwords only; the defaults equal the role names, as in .env.example.
export const ROLE_PASSWORDS = {
  app: passwordFor('DATABASE_URL', 'meterflow_app'),
  worker: passwordFor('WORKER_DATABASE_URL', 'meterflow_worker'),
};

/** Connection URL of a service role to the given database of the test cluster. */
export function roleUrl(dbName: string, role: 'app' | 'worker'): string {
  const u = new URL(ADMIN_URL);
  u.username = role === 'app' ? 'meterflow_app' : 'meterflow_worker';
  u.password = ROLE_PASSWORDS[role];
  u.pathname = `/${dbName}`;
  return u.toString();
}

export interface TestDatabase {
  name: string;
  url: string;
  /** Owner connection: for seeding and assertions. */
  pool: Pool;
  /** The API's connection, as the application role. */
  app: Db;
  /** The dispatcher's connection, as the worker role. */
  worker: WorkerDb;
  drop(): Promise<void>;
}

const NAME_PATTERN = /^mf_(test|tpl)_[0-9a-f_]+$/;

function assertSafeName(name: string): void {
  if (!NAME_PATTERN.test(name)) throw new Error(`Unsafe test database name: ${name}`);
}

async function withAdminClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: ADMIN_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/**
 * Waits until no session is connected to the database, for at most `timeoutMs`.
 * `Pool.end()` resolves once it has asked its idle clients to close, not once their server sessions are gone. A
 * `DROP DATABASE ... WITH (FORCE)` issued right after it can terminate a session that has not read the client's
 * goodbye yet; the server then sends that client a 57P01 error, which the ended pool re-emits with no listener.
 * After the timeout the caller goes on: a session that is still there was leaked by a test.
 */
export async function waitForNoConnections(admin: Client, dbName: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1',
      [dbName],
    );
    if (rows[0].n === 0) return;
    if (Date.now() >= deadline) {
      const left = await admin.query(
        'SELECT pid, usename, state, query FROM pg_stat_activity WHERE datname = $1',
        [dbName],
      );
      console.warn(`${dbName} still has sessions after ${timeoutMs} ms; a test leaked a connection`, left.rows);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function requireRunId(): string {
  const runId = process.env.MF_TEST_RUN_ID;
  if (!runId) {
    throw new Error('MF_TEST_RUN_ID is not set: run this file through the "integration" Jest project');
  }
  return runId;
}

export function templateName(): string {
  const name = `mf_tpl_${requireRunId()}`.toLowerCase();
  assertSafeName(name);
  return name;
}

// By default the database is cloned from the template with all migrations applied;
// `migrated: false` gives an empty database.
export async function createTestDatabase(opts: { migrated?: boolean } = {}): Promise<TestDatabase> {
  const runId = requireRunId();
  const template = opts.migrated === false ? 'template0' : `"${templateName()}"`;
  const name = `mf_test_${runId}_${randomBytes(4).toString('hex')}`.toLowerCase();
  assertSafeName(name);

  await withAdminClient((c) => c.query(`CREATE DATABASE "${name}" TEMPLATE ${template}`));

  const u = new URL(ADMIN_URL);
  u.pathname = `/${name}`;
  const url = u.toString();
  const options = `-c TimeZone=${processTimeZone()}`;
  const pool = new Pool({ connectionString: url, options, max: 10 });
  const app = new Db(new Pool({ connectionString: roleUrl(name, 'app'), options, max: 10 }));
  const worker = new WorkerDb(new Pool({ connectionString: roleUrl(name, 'worker'), options, max: 5 }));

  let dropped = false;
  return {
    name,
    url,
    pool,
    app,
    worker,
    async drop() {
      if (dropped) return;
      dropped = true;
      await app.close();
      await worker.close();
      await pool.end();
      await withAdminClient(async (c) => {
        await waitForNoConnections(c, name);
        await c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      });
    },
  };
}
