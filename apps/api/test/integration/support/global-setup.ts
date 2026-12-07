import { randomBytes } from 'crypto';
import { Client } from 'pg';
import { ADMIN_URL } from './test-db';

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
}
