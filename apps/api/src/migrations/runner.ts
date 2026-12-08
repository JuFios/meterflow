import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Pool } from 'pg';

export interface Migration {
  version: number;
  name: string;
  sql: string;
  checksum: string;
}

// Resolves to apps/api/migrations from both src/migrations (ts-jest) and dist/migrations (compiled).
export const MIGRATIONS_DIR: string = path.resolve(__dirname, '../../migrations');

// Fixed key of the session-level advisory lock that serialises migration runs. Never change it:
// runners using different keys would not exclude each other.
export const MIGRATION_LOCK_KEY = '5063214576354148180';

const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;

export function loadMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`Migrations directory not found: ${dir}`);
  }
  const byVersion = new Map<number, string>();
  const migrations: Migration[] = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.sql')) continue;
    const match = FILE_PATTERN.exec(file);
    if (!match) {
      throw new Error(`Invalid migration file name: ${file} (expected NNNN_name.sql)`);
    }
    const version = Number(match[1]);
    const existing = byVersion.get(version);
    if (existing !== undefined) {
      throw new Error(`Duplicate migration version ${version}: ${existing} and ${file}`);
    }
    byVersion.set(version, file);
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    const checksum = createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
    migrations.push({ version, name: file.slice(0, -'.sql'.length), sql, checksum });
  }
  return migrations.sort((a, b) => a.version - b.version);
}

/**
 * Work a migration needs done first that SQL cannot do, keyed by the migration's version. A hook runs only when its
 * migration is pending, after the earlier pending migrations are committed and while the migration lock is held; if it
 * throws, the run stops and its migration is not applied.
 */
export type MigrationHooks = Record<number, (pool: Pool) => Promise<void>>;

export async function migrate(
  pool: Pool,
  opts: { dir?: string; log?: (message: string) => void; before?: MigrationHooks } = {},
): Promise<{ applied: number[] }> {
  const client = await pool.connect();
  // The lock is held by the session: if cleanup fails, destroy the connection instead of returning it to
  // the pool, so a leaked lock or an aborted transaction can never outlive this call.
  let destroyClient = false;
  try {
    const { rows: lock } = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1::bigint) AS locked',
      [MIGRATION_LOCK_KEY],
    );
    if (!lock[0].locked) {
      opts.log?.('waiting for the migration lock held by another run');
      await client.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_LOCK_KEY]);
    }
    try {
      await client.query(
        `CREATE TABLE IF NOT EXISTS schema_migrations (
           version integer PRIMARY KEY,
           name text NOT NULL,
           checksum text NOT NULL,
           applied_at timestamptz NOT NULL DEFAULT now()
         )`,
      );
      const migrations = loadMigrations(opts.dir);
      const rows = await client.query<{ version: number; name: string; checksum: string }>(
        'SELECT version, name, checksum FROM schema_migrations ORDER BY version',
      );
      const appliedRows = new Map(rows.rows.map((r) => [r.version, r]));
      const byVersion = new Map(migrations.map((m) => [m.version, m]));

      for (const row of rows.rows) {
        const file = byVersion.get(row.version);
        if (!file) {
          throw new Error(`Applied migration ${row.version} (${row.name}) has no file`);
        }
        if (file.checksum !== row.checksum) {
          throw new Error(`Migration ${file.name}.sql was modified after it was applied (checksum mismatch)`);
        }
      }
      const highestApplied = rows.rows.reduce((max, r) => Math.max(max, r.version), 0);
      const pending = migrations.filter((m) => !appliedRows.has(m.version));
      for (const m of pending) {
        if (m.version < highestApplied) {
          throw new Error(`Migration ${m.name}.sql is older than the latest applied migration ${highestApplied}`);
        }
      }

      const applied: number[] = [];
      for (const m of pending) {
        const hook = opts.before?.[m.version];
        if (hook) {
          try {
            await hook(pool);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            throw new Error(`Preparing migration ${m.name}.sql failed: ${message}`, { cause: err });
          }
        }
        try {
          await client.query('BEGIN');
          await client.query(m.sql);
          await client.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [
            m.version,
            m.name,
            m.checksum,
          ]);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {
            destroyClient = true;
          });
          const message = err instanceof Error ? err.message : String(err);
          throw new Error(`Migration ${m.name}.sql failed: ${message}`, { cause: err });
        }
        applied.push(m.version);
        opts.log?.(`applied ${m.name}.sql`);
      }
      return { applied };
    } finally {
      await client.query('SELECT pg_advisory_unlock($1::bigint)', [MIGRATION_LOCK_KEY]).catch(() => {
        destroyClient = true;
      });
    }
  } finally {
    client.release(destroyClient);
  }
}
