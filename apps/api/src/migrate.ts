import { Pool } from 'pg';
import { migrate } from './migrations/runner';
import { loadWebhookSecretKey } from './config';
import { migrationHooks } from './migrations/hooks';
import { assertServiceRolesRestricted, configureRoleLogins } from './migrations/roles';
import { seedDemo } from './seed';

async function main(): Promise<void> {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) {
    // eslint-disable-next-line no-console
    console.error('MIGRATION_DATABASE_URL is not set');
    process.exitCode = 1;
    return;
  }
  const pool = new Pool({ connectionString: url, max: 2 });
  try {
    const key = process.env.WEBHOOK_SECRET_KEY ? loadWebhookSecretKey() : null;
    // eslint-disable-next-line no-console
    const log = (m: string) => console.log(m);
    const { applied } = await migrate(pool, { log, before: migrationHooks(key, log) });
    if (applied.length === 0) {
      // eslint-disable-next-line no-console
      console.log('migrations up to date');
    }
    await assertServiceRolesRestricted(pool);
    await configureRoleLogins(pool, { app: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL });
    if (process.env.SEED_DEMO === 'true') {
      await seedDemo(pool);
      // eslint-disable-next-line no-console
      console.log('demo data seeded');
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
