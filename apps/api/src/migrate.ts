import { Pool } from 'pg';
import { migrate } from './migrations/runner';

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    // eslint-disable-next-line no-console
    console.error('DATABASE_URL is not set');
    process.exitCode = 1;
    return;
  }
  const pool = new Pool({ connectionString: url, max: 2 });
  try {
    // eslint-disable-next-line no-console
    const { applied } = await migrate(pool, { log: (m) => console.log(m) });
    if (applied.length === 0) {
      // eslint-disable-next-line no-console
      console.log('migrations up to date');
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    // Connection failures surface as an AggregateError with an empty message; fall back to its code.
    const e = err as { message?: string; code?: string };
    console.error(`migration failed: ${e.message || e.code || String(err)}`);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

void main();
