import { Queryable } from './db';

/**
 * Transaction-scoped advisory locks per (tenant, UTC month), the one place that builds the lock key.
 *
 * Ingestion takes the shared lock of each month it writes events for; every transaction that issues, adjusts or
 * voids a billing document of a month that has ended takes the exclusive lock of that month as its first statement.
 * So an event either commits before the document reads usage (and is billed) or waits, then sees the issued invoice
 * (and is marked late). Drafts of a month still running take no period lock: they are recomputed by the next run.
 *
 * No deadlock: ingestion holds only shared period locks, taken in month order, plus row locks on usage_daily and
 * the idempotency index. A document transaction holds one exclusive period lock plus row locks on invoices,
 * invoice_lines and late_periods; it only reads usage_daily, and ingestion only reads invoices. The one row both
 * may write is a late_periods row, and each writes it only under its period lock, which excludes the other.
 * Ingestions of one month may insert the same new marks at once; they insert them in key order, like events.
 */

/** Shared locks on the UTC months of the given instants (RFC 3339 texts), taken in month order. */
export async function lockPeriodsShared(q: Queryable, tenantId: string, instants: string[]): Promise<void> {
  if (instants.length === 0) return;
  const months = await q.query<{ m: string }>(
    `SELECT DISTINCT to_char(t::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM') AS m FROM unnest($1::text[]) AS t ORDER BY m`,
    [instants],
  );
  for (const { m } of months.rows) {
    await q.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended($1 || '/' || $2, 0))`, [tenantId, m]);
  }
}

/** Exclusive lock on the UTC month starting at `periodStart` (ISO instant). */
export async function lockPeriodExclusive(q: Queryable, tenantId: string, periodStart: string): Promise<void> {
  await q.query(
    `SELECT pg_advisory_xact_lock(
       hashtextextended($1 || '/' || to_char($2::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM'), 0))`,
    [tenantId, periodStart],
  );
}
