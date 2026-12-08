import { randomBytes } from 'crypto';
import { Client, Pool } from 'pg';
import { configureRoleLogins } from '../../../src/migrations/roles';
import { migrate } from '../../../src/migrations/runner';
import { ADMIN_URL, roleUrl, templateName, waitForNoConnections } from './test-db';

export default async function globalSetup(): Promise<void> {
  process.env.MF_TEST_RUN_ID ??= randomBytes(4).toString('hex');

  const client = new Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    await client.query('SELECT 1');
  } catch (err) {
    const u = new URL(ADMIN_URL);
    const e = err as { code?: string; message?: string };
    // pg error messages never contain the password; the URL itself is not printed.
    const detail = e.message || e.code || 'unknown error';
    throw new Error(
      `Integration tests could not connect to Postgres at ${u.hostname}:${u.port || '5432'} (${detail}). ` +
        'Start it with: docker compose up -d postgres, or set TEST_DATABASE_URL.',
      { cause: err },
    );
  } finally {
    await client.end().catch(() => undefined);
  }

  await createTemplate();
}

async function createTemplate(): Promise<void> {
  const name = templateName();
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    const u = new URL(ADMIN_URL);
    u.pathname = `/${name}`;
    const pool = new Pool({ connectionString: u.toString(), max: 2 });
    try {
      await migrate(pool);
    } catch (err) {
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      throw err;
    }
    // Same passwords on every run, so parallel test workers never see a different one.
    await configureRoleLogins(pool, { app: roleUrl(name, 'app'), worker: roleUrl(name, 'worker') });
    // A template must have no open connections, or cloning it fails.
    await pool.end();
    await waitForNoConnections(admin, name);
  } finally {
    await admin.end();
  }
}
