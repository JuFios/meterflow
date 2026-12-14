import { Injectable } from '@nestjs/common';
import type { DecimalString } from '@meterflow/billing-core';
import { Db, Queryable } from './db';
import { lockPeriodsShared } from './period-lock';
import {
  EventResult,
  IngestResult,
  RejectReason,
  ValidEvent,
  isValidIdempotencyKey,
  validateEvent,
} from './event-validation';

// Usage query bounds, as SQL over the parameters $3 (from) and $4 (to): the first UTC day that starts at or after
// from, the UTC day that contains to, and the instants those days start (microsecond precision, as Postgres keeps).
const FIRST_DAY = `((($3::timestamptz AT TIME ZONE 'UTC') + interval '1 day' - interval '1 microsecond')::date)`;
const LAST_DAY = `(($4::timestamptz AT TIME ZONE 'UTC')::date)`;
const DAYS_START = `(${FIRST_DAY}::timestamp AT TIME ZONE 'UTC')`;
const DAYS_END = `(${LAST_DAY}::timestamp AT TIME ZONE 'UTC')`;
// The raw-event edges of a range: [from, LEFT_END) before the whole days and [RIGHT_START, to) after them. A range
// without a whole day is read entirely as the left edge, and its right edge is the empty range [to, to).
const LEFT_END = `(CASE WHEN ${FIRST_DAY} < ${LAST_DAY} THEN ${DAYS_START} ELSE $4::timestamptz END)`;
const RIGHT_START = `(CASE WHEN ${FIRST_DAY} < ${LAST_DAY} THEN ${DAYS_END} ELSE $4::timestamptz END)`;

// Clock skew between event producers and the database.
export const FUTURE_TOLERANCE_MINUTES = 5;

type BillingReason = Extract<
  RejectReason,
  'unknown_customer' | 'occurred_at_in_future' | 'no_active_subscription' | 'meter_not_in_plan'
>;

const REJECT_MESSAGES: Record<BillingReason, string> = {
  unknown_customer: 'unknown customer',
  occurred_at_in_future: `occurredAt is more than ${FUTURE_TOLERANCE_MINUTES} minutes in the future`,
  no_active_subscription: 'the customer has no subscription active at occurredAt',
  meter_not_in_plan: "the meter is not in the plan of the customer's subscription at occurredAt",
};

@Injectable()
export class EventsService {
  constructor(private readonly db: Db) {}

  async ingest(tenantId: string, raw: unknown[]): Promise<IngestResult> {
    const results: (EventResult | undefined)[] = new Array(raw.length).fill(undefined);
    const valid: { index: number; event: ValidEvent }[] = [];
    raw.forEach((item, index) => {
      const checked = validateEvent(item);
      if (checked.ok) {
        valid.push({ index, event: checked.event });
        return;
      }
      const key = (item as { idempotencyKey?: unknown } | null)?.idempotencyKey;
      const rejected: EventResult = { index, status: 'rejected', reason: checked.reason, message: checked.message };
      if (typeof item === 'object' && item !== null && !Array.isArray(item) && isValidIdempotencyKey(key)) {
        rejected.idempotencyKey = key;
      }
      results[index] = rejected;
    });

    if (valid.length > 0) {
      await this.db.withTenant(tenantId, async (q) => {
        const reasons = await this.classify(q, tenantId, valid.map((v) => v.event));

        // The first occurrence of a key in the batch is the one to insert; later ones are compared with what is
        // stored for the key once the insert has run.
        const candidates: { index: number; event: ValidEvent }[] = [];
        const repeats: { index: number; event: ValidEvent }[] = [];
        const claimed = new Set<string>();
        for (const [n, v] of valid.entries()) {
          const reason = reasons[n];
          if (reason) {
            results[v.index] = {
              index: v.index,
              idempotencyKey: v.event.idempotencyKey,
              status: 'rejected',
              reason: reason.reason,
              message: reason.message,
            };
          } else if (claimed.has(v.event.idempotencyKey)) {
            repeats.push(v);
          } else {
            claimed.add(v.event.idempotencyKey);
            candidates.push(v);
          }
        }

        const insertedKeys = new Set<string>();
        if (candidates.length > 0) {
          // The unique constraint on (tenant_id, idempotency_key) decides: of any number of racing inserts of one
          // key exactly one stores a row. Rows sorted by key give concurrent batches the same lock order.
          // Billing of a month excludes writers of that month, so the late check below cannot miss an issuing.
          await lockPeriodsShared(q, tenantId, candidates.map((c) => c.event.occurredAt));
          const inserted = await q.query<{ idempotency_key: string; customer_id: string; occurred_at: Date }>(
            `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
             SELECT $1, i.k, i.c, i.m, i.q::numeric, i.t::timestamptz
               FROM unnest($2::text[], $3::uuid[], $4::text[], $5::text[], $6::text[]) AS i (k, c, m, q, t)
              ORDER BY i.k
             ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
             RETURNING idempotency_key, customer_id, occurred_at`,
            [
              tenantId,
              candidates.map((c) => c.event.idempotencyKey),
              candidates.map((c) => c.event.customerId),
              candidates.map((c) => c.event.meter),
              candidates.map((c) => c.event.quantity),
              candidates.map((c) => c.event.occurredAt),
            ],
          );
          for (const r of inserted.rows) insertedKeys.add(r.idempotency_key);
          // An event stored for a month whose invoice is already issued is not in that invoice: mark the month.
          // Only stored events mark; duplicates and conflicts insert nothing, so they never do. Marks are inserted
          // in key order: two batches inserting the same new marks wait for each other's row, so they must agree on it.
          if (inserted.rows.length > 0) {
            await q.query(
              `INSERT INTO late_periods (tenant_id, customer_id, period_start)
               SELECT DISTINCT $1::uuid, r.c, date_trunc('month', r.t AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
                 FROM unnest($2::uuid[], $3::timestamptz[]) AS r (c, t)
                WHERE EXISTS (SELECT 1 FROM invoices i WHERE i.tenant_id = $1 AND i.customer_id = r.c
                                AND i.period_start = date_trunc('month', r.t AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
                                AND i.kind = 'regular' AND i.status = 'issued')
                ORDER BY 2, 3
               ON CONFLICT DO NOTHING`,
              [tenantId, inserted.rows.map((r) => r.customer_id), inserted.rows.map((r) => r.occurred_at)],
            );
          }
        }
        for (const c of candidates) {
          if (insertedKeys.has(c.event.idempotencyKey)) {
            results[c.index] = { index: c.index, idempotencyKey: c.event.idempotencyKey, status: 'accepted' };
          }
        }

        const unresolved = [...candidates.filter((c) => !insertedKeys.has(c.event.idempotencyKey)), ...repeats];
        if (unresolved.length > 0) {
          const same = await this.compareWithStored(q, tenantId, unresolved);
          for (const [i, u] of unresolved.entries()) {
            results[u.index] = same[i]
              ? { index: u.index, idempotencyKey: u.event.idempotencyKey, status: 'duplicate' }
              : {
                  index: u.index,
                  idempotencyKey: u.event.idempotencyKey,
                  status: 'conflict',
                  message: 'idempotency key already used for a different event',
                };
          }
        }
      });
    }

    const final = results as EventResult[];
    const count = (status: EventResult['status']) => final.filter((r) => r.status === status).length;
    return {
      accepted: count('accepted'),
      duplicates: count('duplicate'),
      conflicts: count('conflict'),
      rejected: count('rejected'),
      results: final,
    };
  }

  /**
   * For each event, the first reason it cannot be billed, or null when it can: unknown customer, an occurredAt more
   * than the tolerance ahead of the database clock (one clock for all API instances), no subscription active at
   * occurredAt (half-open), or a meter that is not in the plan of such a subscription. The API changes subscriptions
   * only from a midnight more than PLAN_CHANGE_MARGIN_MINUTES ahead, checked against the clock as the change's last
   * statement (see SubscriptionsService), so a change never reaches the instant of an event an ingestion racing it
   * accepts against the old subscription.
   */
  private async classify(
    q: Queryable,
    tenantId: string,
    events: ValidEvent[],
  ): Promise<({ reason: BillingReason; message: string } | null)[]> {
    const { rows } = await q.query<{ ord: string; reason: BillingReason | null }>(
      `SELECT i.ord,
              CASE
                -- A stored key is answered duplicate or conflict against the stored event, even if the plan or
                -- subscription has changed since, so a retry never reports a stored event as not stored.
                WHEN EXISTS (SELECT 1 FROM usage_events e WHERE e.tenant_id = $1 AND e.idempotency_key = i.k) THEN NULL
                WHEN c.id IS NULL THEN 'unknown_customer'
                WHEN i.t::timestamptz > now() + make_interval(mins => $5::int) THEN 'occurred_at_in_future'
                WHEN NOT EXISTS (
                  SELECT 1 FROM subscriptions s
                   WHERE s.tenant_id = $1 AND s.customer_id = i.c
                     AND s.started_at <= i.t::timestamptz AND (s.ended_at IS NULL OR i.t::timestamptz < s.ended_at)
                ) THEN 'no_active_subscription'
                WHEN NOT EXISTS (SELECT 1 FROM meters mt WHERE mt.tenant_id = $1 AND mt.key = i.m)
                  OR NOT EXISTS (
                    SELECT 1 FROM subscriptions s
                      JOIN plans p ON p.tenant_id = s.tenant_id AND p.id = s.plan_id
                     WHERE s.tenant_id = $1 AND s.customer_id = i.c
                       AND s.started_at <= i.t::timestamptz AND (s.ended_at IS NULL OR i.t::timestamptz < s.ended_at)
                       AND p.definition -> 'meters' ? i.m
                  ) THEN 'meter_not_in_plan'
              END AS reason
         FROM unnest($2::uuid[], $3::text[], $4::text[], $6::text[]) WITH ORDINALITY AS i (c, m, t, k, ord)
         LEFT JOIN customers c ON c.tenant_id = $1 AND c.id = i.c`,
      [
        tenantId,
        events.map((e) => e.customerId),
        events.map((e) => e.meter),
        events.map((e) => e.occurredAt),
        FUTURE_TOLERANCE_MINUTES,
        events.map((e) => e.idempotencyKey),
      ],
    );
    const byOrd = new Map(rows.map((r) => [Number(r.ord), r.reason]));
    return events.map((_, i) => {
      const reason = byOrd.get(i + 1);
      if (reason === undefined) throw new Error('an event was not classified');
      return reason ? { reason, message: REJECT_MESSAGES[reason] } : null;
    });
  }

  /**
   * For each event, whether it equals the event stored under its key: same customer, meter, numerically equal
   * quantity and the same instant, compared by Postgres (`1.50` = `1.5`, `+02:00` = `Z` for the same instant).
   * The stored event is visible here: an insert that skipped a key waited for the row's transaction to commit,
   * and a row inserted earlier in this transaction is visible to it. Events are never deleted.
   */
  private async compareWithStored(
    q: Queryable,
    tenantId: string,
    events: { event: ValidEvent }[],
  ): Promise<boolean[]> {
    const { rows } = await q.query<{ ord: string; same: boolean }>(
      `SELECT i.ord, (e.customer_id = i.c AND e.meter = i.m AND e.quantity = i.q::numeric
                      AND e.occurred_at = i.t::timestamptz) AS same
         FROM unnest($2::text[], $3::uuid[], $4::text[], $5::text[], $6::text[]) WITH ORDINALITY AS i (k, c, m, q, t, ord)
         JOIN usage_events e ON e.tenant_id = $1 AND e.idempotency_key = i.k`,
      [
        tenantId,
        events.map((u) => u.event.idempotencyKey),
        events.map((u) => u.event.customerId),
        events.map((u) => u.event.meter),
        events.map((u) => u.event.quantity),
        events.map((u) => u.event.occurredAt),
      ],
    );
    const same = new Map(rows.map((r) => [Number(r.ord), r.same]));
    return events.map((_, i) => {
      const result = same.get(i + 1);
      if (result === undefined) throw new Error('an idempotency key that was not inserted has no stored event');
      return result;
    });
  }

  /**
   * Usage per meter in [from, to), as exact decimal strings. `from` and `to` are RFC 3339 instants with an offset.
   * Whole UTC days are read from the daily aggregates; only the partial days at either end scan raw events.
   */
  async usage(tenantId: string, customerId: string, from: string, to: string): Promise<Record<string, DecimalString>> {
    return this.db.withTenant(tenantId, (q) => this.usageIn(q, tenantId, customerId, from, to));
  }

  /**
   * Usage per UTC day and meter for the days in [from, to), read from the daily aggregates only.
   * `from` and `to` are dates written YYYY-MM-DD. Days without usage are left out.
   */
  async dailyUsage(
    tenantId: string,
    customerId: string,
    from: string,
    to: string,
  ): Promise<{ day: string; meter: string; quantity: DecimalString }[]> {
    // to_char keeps the day a fixed-format string: day::text follows the session DateStyle, and node-pg would turn
    // a raw date into a JS Date in the server's local time.
    return this.db.withTenant(tenantId, async (q) => {
      const { rows } = await q.query<{ day: string; meter: string; quantity: DecimalString }>(
        `SELECT to_char(day, 'YYYY-MM-DD') AS day, meter, trim_scale(quantity)::text AS quantity
           FROM usage_daily
          WHERE tenant_id = $1 AND customer_id = $2 AND day >= $3::date AND day < $4::date
          ORDER BY day, meter`,
        [tenantId, customerId, from, to],
      );
      return rows;
    });
  }

  /** Same as `usage`, but runs inside the caller's transaction. */
  async usageIn(
    q: Queryable,
    tenantId: string,
    customerId: string,
    from: string,
    to: string,
  ): Promise<Record<string, DecimalString>> {
    // Each edge is a plain time range of the customer's events, so both are index ranges of
    // usage_events_customer_time_idx, and an empty edge (any edge of a range from midnight to midnight) is an empty
    // range the index answers without reading an event. Edges written as conditions that fold to false instead cost
    // far more than they read: under row-level security the policy's condition stays, so Postgres plans a scan of the
    // whole table under the false filter, and on a large table that scan's estimate makes it start parallel workers
    // and compile the plan with JIT on every call, although the scan never runs.
    const { rows } = await q.query<{ meter: string; quantity: string }>(
      `SELECT meter, trim_scale(sum(quantity))::text AS quantity FROM (
         SELECT d.meter, d.quantity FROM usage_daily d
          WHERE d.tenant_id = $1 AND d.customer_id = $2 AND d.day >= ${FIRST_DAY} AND d.day < ${LAST_DAY}
         UNION ALL
         SELECT e.meter, e.quantity FROM usage_events e
          WHERE e.tenant_id = $1 AND e.customer_id = $2 AND e.occurred_at >= $3 AND e.occurred_at < ${LEFT_END}
         UNION ALL
         SELECT e.meter, e.quantity FROM usage_events e
          WHERE e.tenant_id = $1 AND e.customer_id = $2 AND e.occurred_at >= ${RIGHT_START} AND e.occurred_at < $4
       ) u
       GROUP BY meter`,
      [tenantId, customerId, from, to],
    );
    return Object.fromEntries(rows.map((r) => [r.meter, r.quantity]));
  }
}
