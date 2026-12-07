import { randomBytes } from 'crypto';
import { Client, Pool } from 'pg';
import { Db } from '../../../src/db';

export const ADMIN_URL: string =
  process.env.TEST_DATABASE_URL ?? 'postgres://meterflow:meterflow@localhost:5432/meterflow';

export interface TestDatabase {
  name: string;
  url: string;
  pool: Pool;
  drop(): Promise<void>;
}

const NAME_PATTERN = /^mf_(test|tpl)_[0-9a-f_]+$/;

function assertSafeName(name: string): void {
  if (!NAME_PATTERN.test(name)) throw new Error(`Unsafe test database name: ${name}`);
}

// ICU reports some zones under legacy IDs (e.g. Asia/Katmandu, Europe/Kiev); the Postgres image's
// tz database does not know those links, so map them to the current names.
const ZONE_ALIASES: Record<string, string> = {
  'Europe/Kiev': 'Europe/Kyiv',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Asia/Rangoon': 'Asia/Yangon',
};

export function processTimeZone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return ZONE_ALIASES[zone] ?? zone;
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
  const pool = new Pool({ connectionString: url, options: `-c TimeZone=${processTimeZone()}`, max: 10 });

  let dropped = false;
  return {
    name,
    url,
    pool,
    async drop() {
      if (dropped) return;
      dropped = true;
      await pool.end();
      await withAdminClient((c) => c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
    },
  };
}

export function asDb(pool: Pool): Db {
  return Object.assign(Object.create(Db.prototype), { pool }) as Db;
}
