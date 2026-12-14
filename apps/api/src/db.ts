import { OnApplicationShutdown } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { isUuid } from './text';

/** What code running inside a tenant transaction may do: run statements, nothing else. */
export type Queryable = Pick<PoolClient, 'query'>;

/**
 * Checks a connection out of the pool for several statements. While a connection is checked out the pool stops
 * listening to it, and a connection the server ends then (a restart, a failover, an administrator) emits 'error': with
 * no listener that crashes the process. Here the error is kept instead; the running statement fails with it anyway,
 * and `release` destroys such a connection rather than handing it to the next caller. Pass a release error to destroy
 * a connection for another reason (a failed ROLLBACK or unlock).
 */
export async function checkOut(pool: Pool): Promise<{ client: PoolClient; release: (err?: Error) => void }> {
  const client = await pool.connect();
  let lost: Error | undefined;
  const onError = (err: Error): void => {
    lost ??= err;
  };
  client.on('error', onError);
  return {
    client,
    release: (err) => {
      client.off('error', onError);
      client.release(err ?? lost);
    },
  };
}

/**
 * Runs `fn` in one transaction whose row-level security scope is `tenantId`.
 * The setting is transaction-local (`set_config(..., true)`), so it ends with COMMIT or ROLLBACK and never
 * survives on the pooled connection. A connection whose ROLLBACK failed is destroyed instead of being reused.
 *
 * `readOnlySnapshot` opens the transaction at REPEATABLE READ and READ ONLY. Under READ COMMITTED every statement
 * sees a new snapshot, so an event committed between two queries of a report would show up in one and not in the
 * other and produce a false difference. At REPEATABLE READ all statements read the snapshot taken by the first one.
 * Every other transaction runs at READ COMMITTED, named in BEGIN rather than taken from the server's default: the
 * database's own checks (migration 0021) accept writes only at that level, so a server configured for another
 * default must not turn every write into an error. The level must be part of BEGIN: it cannot be changed after the
 * first query.
 */
export async function inTenantTransaction<T>(
  pool: Pool,
  tenantId: string,
  fn: (q: Queryable) => Promise<T>,
  opts: { readOnlySnapshot?: boolean } = {},
): Promise<T> {
  if (!isUuid(tenantId)) throw new Error('tenant id must be a UUID');
  const { client, release } = await checkOut(pool);
  let broken: Error | undefined;
  try {
    const begin = opts.readOnlySnapshot ? 'REPEATABLE READ READ ONLY' : 'READ COMMITTED';
    await client.query(`BEGIN ISOLATION LEVEL ${begin}`);
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((rollbackErr: Error) => {
      broken = rollbackErr;
    });
    throw err;
  } finally {
    release(broken);
  }
}

/**
 * Time limits of a service session. A statement that runs longer is cancelled, and so is one waiting that long for a
 * lock, so a stuck query cannot hold a month's billing lock, and stall ingestion of that month, without end. A
 * session that stays idle inside a transaction is closed, which ends the transaction and its locks. Reconciliation,
 * the longest statement, takes about 0.4 s on a tenant-month of 410,000 events.
 */
export const SERVICE_TIME_LIMITS = '-c statement_timeout=30s -c idle_in_transaction_session_timeout=60s';

/**
 * No JIT compilation of plans. Postgres compiles a plan once the planner's estimate passes `jit_above_cost`, and
 * estimates over the large event and delivery tables pass it although the statements read little: on the bench data
 * the compiling took longer than the running (15-22 ms for the webhook claim, under 1 ms to run it), and
 * reconciliation's two scans took 299 + 369 ms with JIT and 251 + 306 ms without (Q5 and Q5j of
 * bench/results/explain-after.txt).
 */
export const SERVICE_PLANNER = '-c jit=off';

/**
 * Connection settings of a service session: the time limits and the planner setting above, and READ COMMITTED as the
 * default level, whatever the server's or the database's default. Transactions name their level in BEGIN, but single
 * statements outside one (the worker's claim, the API key lookup) run at the session default, and the database's
 * checks of migration 0021 accept writes only at READ COMMITTED. `pg` lets an `options` parameter of the URL replace
 * the `options` setting, so the URL's own options are kept: they come after the time limits and the planner setting,
 * so a deployment can change those, and before the isolation level, which it cannot.
 */
function serviceSessions(variable: string, url: string): { connectionString: string; options: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Not echoing the value: it carries the password.
    throw new Error(`${variable} must be a postgres:// URL`);
  }
  const own = parsed.searchParams.get('options');
  parsed.searchParams.delete('options');
  const options = [SERVICE_TIME_LIMITS, SERVICE_PLANNER, own, '-c default_transaction_isolation=read\\ committed']
    .filter(Boolean)
    .join(' ');
  return { connectionString: parsed.toString(), options };
}

/**
 * Opens a pool from a connection URL in the environment and refuses it if its role is a superuser or has
 * BYPASSRLS: row-level security would not apply to it, so the database's line of tenant isolation would be
 * silently off (for example with an old configuration that still points at the schema owner).
 */
export async function connectFromEnv(variable: string, max: number): Promise<Pool> {
  const configured = process.env[variable];
  if (!configured) throw new Error(`${variable} is not set`);
  const pool = new Pool({ max, ...serviceSessions(variable, configured) });
  try {
    await assertRowSecurityApplies(pool, variable);
  } catch (err) {
    await pool.end();
    throw err;
  }
  return pool;
}

/**
 * Refuses a connection whose role is a superuser or has BYPASSRLS, or is a member of such a role (it could
 * `SET ROLE` to it). `pg_has_role(..., 'MEMBER')` is true for the role itself and for indirect membership.
 */
export async function assertRowSecurityApplies(pool: Pool, variable: string): Promise<void> {
  const { rows } = await pool.query<{ bypass: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_roles r
                     WHERE (r.rolsuper OR r.rolbypassrls) AND pg_has_role(current_user, r.oid, 'MEMBER')) AS bypass`,
  );
  if (rows[0]?.bypass !== false) {
    throw new Error(`${variable} connects as a role that bypasses row-level security; use the service role`);
  }
}

/**
 * The API's connection, as the application role. Every statement on tenant data runs through `withTenant`;
 * the pool itself is not exposed, so no query can run without a tenant scope.
 */
export class Db implements OnApplicationShutdown {
  private closed = false;

  constructor(private readonly pool: Pool) {}

  static async connect(): Promise<Db> {
    return new Db(await connectFromEnv('DATABASE_URL', 20));
  }

  withTenant<T>(
    tenantId: string,
    fn: (q: Queryable) => Promise<T>,
    opts?: { readOnlySnapshot?: boolean },
  ): Promise<T> {
    return inTenantTransaction(this.pool, tenantId, fn, opts);
  }

  /**
   * Finds an active API key by id before the tenant is known. The application role cannot read key hashes;
   * `api_key_lookup` is a SECURITY DEFINER function that returns only the tenant and hash of an active key, and
   * `usedRecently`: whether its last use was recorded within the last minute.
   */
  async lookupApiKey(id: string): Promise<{ tenantId: string; secretHash: Buffer; usedRecently: boolean } | null> {
    const { rows } = await this.pool.query<{ tenant_id: string; secret_hash: Buffer; used_recently: boolean }>(
      `SELECT tenant_id, secret_hash, used_recently FROM api_key_lookup($1)`,
      [id],
    );
    if (rows.length === 0) return null;
    return { tenantId: rows[0].tenant_id, secretHash: rows[0].secret_hash, usedRecently: rows[0].used_recently };
  }

  /** Resolves if the database answers a trivial query within `timeoutMs`; rejects if it fails or is slower. */
  async ping(timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const query = this.pool.query('SELECT 1');
    // A query that fails after the timeout has already been answered; keep that from being unhandled.
    query.catch(() => undefined);
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`database ping timed out after ${timeoutMs} ms`)), timeoutMs);
    });
    try {
      await Promise.race([query, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.pool.end();
  }

  /** After every destroy hook, so work that waits there for what is in flight can still finish its queries. */
  onApplicationShutdown(): Promise<void> {
    return this.close();
  }
}
