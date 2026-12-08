import { BadRequestException, Injectable } from '@nestjs/common';
import { monthPeriod, parsePlan, ratePeriod, sumDecimals } from '@meterflow/billing-core';
import type { DocumentLine, Period, Segment } from '@meterflow/billing-core';
import { Db, Queryable } from './db';

export type ReconciliationStatus = 'matched' | 'pending_adjustment' | 'not_invoiced' | 'discrepancy';

export interface ReconciliationRow {
  customerId: string;
  kind: 'fees' | 'usage';
  planId: string | null;
  meter: string | null;
  segmentStart: string | null;
  segmentEnd: string | null;
  expectedQuantity: string | null;
  invoicedQuantity: string | null;
  expectedCents: string;
  invoicedCents: string;
  status: ReconciliationStatus;
}

export interface AggregateMismatch {
  customerId: string;
  meter: string;
  day: string;
  aggregate: string;
  raw: string;
}

export interface Reconciliation {
  month: string;
  ok: boolean;
  rows: ReconciliationRow[];
  aggregates: { ok: boolean; mismatches: AggregateMismatch[] };
}

interface Subscription {
  id: string;
  customerId: string;
  startedAt: Date;
  endedAt: Date | null;
  definition: unknown;
}

interface InvoicedLine {
  customerId: string;
  kind: string;
  planId: string;
  segmentStart: Date;
  segmentEnd: Date;
  meter: string | null;
  quantity: string;
  amountCents: bigint;
}

interface UsageKey {
  planId: string;
  segmentStart: Date;
  segmentEnd: Date;
  meter: string;
}

interface UsageTotals extends UsageKey {
  expectedQuantity: string[];
  invoicedQuantity: string[];
  expectedCents: bigint;
  invoicedCents: bigint;
}

const FEE_KINDS = new Set(['base', 'proration_credit', 'proration_charge']);

const keyOf = (k: UsageKey): string => JSON.stringify([k.planId, k.segmentStart.getTime(), k.segmentEnd.getTime(), k.meter]);

/** The same quantity written with or without trailing zeros compares equal. */
const normalize = (value: string): string => sumDecimals([value]);

/**
 * Proves, for one ended month, that what was invoiced equals the rating of everything that was accepted.
 *
 * For every customer the expected invoice is rebuilt from scratch: the customer's subscription segments of the month,
 * the raw usage events inside each segment, and the rating of both by the billing core. It is compared line group by
 * line group with the lines of the issued documents of the month (the regular invoice plus its adjustments; drafts
 * are not invoices and void documents are cancelled). The usage is summed from the raw events, never from the daily
 * aggregates the invoice run reads, so a wrong aggregate cannot hide a wrong invoice; the aggregates are checked
 * against the raw events separately.
 *
 * Everything is read in one READ ONLY REPEATABLE READ transaction. Under READ COMMITTED each statement sees a new
 * snapshot, so an event or an invoice committed between two queries would be seen by one side only and show a
 * difference that never existed. One snapshot makes the report a consistent picture of a single moment.
 *
 * Statuses of a row: `not_invoiced` when the customer has no issued regular invoice for the month; `matched` when
 * quantity and amount are equal; `pending_adjustment` when usage differs but a late-usage mark waits for the next run
 * to bill the difference; `discrepancy` otherwise. Accepted usage that no line can bill (outside every subscription,
 * or of a meter the plan does not price) is always reported as a `discrepancy`, never skipped.
 */
@Injectable()
export class ReconciliationService {
  constructor(private readonly db: Db) {}

  async reconcile(tenantId: string, month: string): Promise<Reconciliation> {
    const period = monthPeriod(month);
    return this.db.withTenant(tenantId, (q) => this.read(q, tenantId, month, period), { readOnlySnapshot: true });
  }

  private async read(
    q: Queryable,
    tenantId: string,
    month: string,
    period: Period,
  ): Promise<Reconciliation> {
    const start = period.start.toISOString();
    const end = period.end.toISOString();

    const clock = await q.query<{ ended: boolean }>(`SELECT now() >= $1::timestamptz AS ended`, [end]);
    if (!clock.rows[0].ended) throw new BadRequestException('month has not ended');

    const subscriptionRows = await q.query<{
      id: string;
      customer_id: string;
      started_at: Date;
      ended_at: Date | null;
      definition: unknown;
    }>(
      `SELECT s.id, s.customer_id, s.started_at, s.ended_at, p.definition
         FROM subscriptions s JOIN plans p ON p.tenant_id = s.tenant_id AND p.id = s.plan_id
        WHERE s.tenant_id = $1 AND s.started_at < $3 AND (s.ended_at IS NULL OR s.ended_at > $2)
        ORDER BY s.customer_id, s.started_at`,
      [tenantId, start, end],
    );
    const subscriptions: Subscription[] = subscriptionRows.rows.map((r) => ({
      id: r.id,
      customerId: r.customer_id,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      definition: r.definition,
    }));

    // An event matches at most one subscription, because subscriptions of a customer never overlap.
    const rawRows = await q.query<{
      customer_id: string;
      subscription_id: string | null;
      meter: string;
      quantity: string;
    }>(
      `SELECT e.customer_id, s.id AS subscription_id, e.meter, trim_scale(sum(e.quantity))::text AS quantity
         FROM usage_events e
         LEFT JOIN subscriptions s ON s.tenant_id = e.tenant_id AND s.customer_id = e.customer_id
                                  AND e.occurred_at >= s.started_at AND (s.ended_at IS NULL OR e.occurred_at < s.ended_at)
        WHERE e.tenant_id = $1 AND e.occurred_at >= $2 AND e.occurred_at < $3
        GROUP BY 1, 2, 3`,
      [tenantId, start, end],
    );

    const documents = await q.query<{ customer_id: string; kind: 'regular' | 'adjustment' }>(
      `SELECT DISTINCT customer_id, kind FROM invoices
        WHERE tenant_id = $1 AND period_start = $2 AND status = 'issued'`,
      [tenantId, start],
    );
    const lineRows = await q.query<{
      customer_id: string;
      kind: string;
      plan_id: string;
      segment_start: Date;
      segment_end: Date;
      meter: string | null;
      quantity: string;
      amount_cents: string;
    }>(
      `SELECT i.customer_id, l.kind, l.plan_id, l.segment_start, l.segment_end, l.meter, l.quantity::text AS quantity,
              l.amount_cents::text AS amount_cents
         FROM invoice_lines l JOIN invoices i ON i.tenant_id = l.tenant_id AND i.id = l.invoice_id
        WHERE i.tenant_id = $1 AND i.period_start = $2 AND i.status = 'issued'`,
      [tenantId, start],
    );
    const invoiced: InvoicedLine[] = lineRows.rows.map((r) => ({
      customerId: r.customer_id,
      kind: r.kind,
      planId: r.plan_id,
      segmentStart: r.segment_start,
      segmentEnd: r.segment_end,
      meter: r.meter,
      quantity: r.quantity,
      amountCents: BigInt(r.amount_cents),
    }));

    const marks = await q.query<{ customer_id: string }>(
      `SELECT customer_id FROM late_periods WHERE tenant_id = $1 AND period_start = $2`,
      [tenantId, start],
    );
    const marked = new Set(marks.rows.map((r) => r.customer_id));
    const hasRegular = new Set(documents.rows.filter((d) => d.kind === 'regular').map((d) => d.customer_id));

    const customers = [
      ...new Set([
        ...subscriptions.map((s) => s.customerId),
        ...rawRows.rows.map((r) => r.customer_id),
        ...documents.rows.map((d) => d.customer_id),
      ]),
    ].sort();

    const rows: ReconciliationRow[] = [];
    for (const customerId of customers) {
      const mine = subscriptions.filter((s) => s.customerId === customerId);
      const raw = rawRows.rows.filter((r) => r.customer_id === customerId);
      const segments: Segment[] = mine.map((s) => ({
        plan: parsePlan(s.definition),
        start: new Date(Math.max(s.startedAt.getTime(), period.start.getTime())),
        end: new Date(Math.min((s.endedAt ?? period.end).getTime(), period.end.getTime())),
        usage: Object.fromEntries(raw.filter((r) => r.subscription_id === s.id).map((r) => [r.meter, r.quantity])),
      }));
      const rated = ratePeriod(period, segments);
      const lines = invoiced.filter((l) => l.customerId === customerId);
      // Adjustments bill usage only, so a late-usage mark can explain a usage difference but never a fee one.
      const statusOf = (equal: boolean, adjustable: boolean): ReconciliationStatus => {
        if (!hasRegular.has(customerId)) return 'not_invoiced';
        if (equal) return 'matched';
        return adjustable && marked.has(customerId) ? 'pending_adjustment' : 'discrepancy';
      };

      let expectedFees = 0n;
      for (const l of rated.lines) if (FEE_KINDS.has(l.kind)) expectedFees += l.amountCents;
      let invoicedFees = 0n;
      let invoicedFeeLines = 0;
      for (const l of lines) {
        if (!FEE_KINDS.has(l.kind)) continue;
        invoicedFees += l.amountCents;
        invoicedFeeLines += 1;
      }
      // A customer without a subscription in the month and without invoiced fees has no fees to reconcile.
      if (segments.length > 0 || invoicedFeeLines > 0) {
        rows.push({
          customerId,
          kind: 'fees',
          planId: null,
          meter: null,
          segmentStart: null,
          segmentEnd: null,
          expectedQuantity: null,
          invoicedQuantity: null,
          expectedCents: expectedFees.toString(),
          invoicedCents: invoicedFees.toString(),
          status: statusOf(expectedFees === invoicedFees, false),
        });
      }

      const groups = new Map<string, UsageTotals>();
      const group = (key: UsageKey): UsageTotals => {
        const id = keyOf(key);
        let entry = groups.get(id);
        if (!entry) {
          entry = {
            planId: key.planId,
            segmentStart: key.segmentStart,
            segmentEnd: key.segmentEnd,
            meter: key.meter,
            expectedQuantity: [],
            invoicedQuantity: [],
            expectedCents: 0n,
            invoicedCents: 0n,
          };
          groups.set(id, entry);
        }
        return entry;
      };
      for (const l of rated.lines as DocumentLine[]) {
        if (l.kind !== 'usage' || l.meter === null) continue;
        const entry = group({ planId: l.planId, segmentStart: l.segmentStart, segmentEnd: l.segmentEnd, meter: l.meter });
        entry.expectedQuantity.push(l.quantity);
        entry.expectedCents += l.amountCents;
      }
      for (const l of lines) {
        if ((l.kind !== 'usage' && l.kind !== 'adjustment') || l.meter === null) continue;
        const entry = group({ planId: l.planId, segmentStart: l.segmentStart, segmentEnd: l.segmentEnd, meter: l.meter });
        entry.invoicedQuantity.push(l.quantity);
        entry.invoicedCents += l.amountCents;
      }
      const ordered = [...groups.values()].sort(
        (a, b) =>
          a.segmentStart.getTime() - b.segmentStart.getTime() ||
          (a.planId < b.planId ? -1 : a.planId > b.planId ? 1 : 0) ||
          (a.meter < b.meter ? -1 : a.meter > b.meter ? 1 : 0),
      );
      for (const g of ordered) {
        const expectedQuantity = sumDecimals(g.expectedQuantity);
        const invoicedQuantity = sumDecimals(g.invoicedQuantity);
        rows.push({
          customerId,
          kind: 'usage',
          planId: g.planId,
          meter: g.meter,
          segmentStart: g.segmentStart.toISOString(),
          segmentEnd: g.segmentEnd.toISOString(),
          expectedQuantity,
          invoicedQuantity,
          expectedCents: g.expectedCents.toString(),
          invoicedCents: g.invoicedCents.toString(),
          status: statusOf(
            normalize(expectedQuantity) === normalize(invoicedQuantity) && g.expectedCents === g.invoicedCents,
            true,
          ),
        });
      }

      // Accepted usage that no line can bill is never skipped silently.
      const unbillable = (meter: string, quantity: string, segmentStart: Date | null): ReconciliationRow => ({
        customerId,
        kind: 'usage',
        planId: null,
        meter,
        segmentStart: segmentStart === null ? null : segmentStart.toISOString(),
        segmentEnd: null,
        expectedQuantity: quantity,
        invoicedQuantity: '0',
        expectedCents: '0',
        invoicedCents: '0',
        status: 'discrepancy',
      });
      for (const u of rated.unpriced) rows.push(unbillable(u.meter, u.quantity, u.segmentStart));
      for (const r of raw.filter((x) => x.subscription_id === null).sort((a, b) => (a.meter < b.meter ? -1 : 1))) {
        rows.push(unbillable(r.meter, r.quantity, null));
      }
    }

    const mismatchRows = await q.query<{
      customer_id: string;
      meter: string;
      day: string;
      aggregate: string;
      raw: string;
    }>(
      `SELECT customer_id, meter, to_char(day, 'YYYY-MM-DD') AS day,
              trim_scale(coalesce(d.quantity, 0))::text AS aggregate, trim_scale(coalesce(r.quantity, 0))::text AS raw
         FROM (SELECT customer_id, meter, day, quantity, event_count FROM usage_daily
                WHERE tenant_id = $1 AND day >= ($2::timestamptz AT TIME ZONE 'UTC')::date
                  AND day < ($3::timestamptz AT TIME ZONE 'UTC')::date) d
         FULL OUTER JOIN
              (SELECT customer_id, meter, (occurred_at AT TIME ZONE 'UTC')::date AS day, sum(quantity) AS quantity,
                      count(*) AS event_count
                 FROM usage_events
                WHERE tenant_id = $1 AND occurred_at >= $2 AND occurred_at < $3
                GROUP BY 1, 2, 3) r USING (customer_id, meter, day)
        WHERE coalesce(d.quantity, 0) <> coalesce(r.quantity, 0)
           OR coalesce(d.event_count, 0) <> coalesce(r.event_count, 0)
        ORDER BY customer_id, meter, day`,
      [tenantId, start, end],
    );
    const mismatches: AggregateMismatch[] = mismatchRows.rows.map((r) => ({
      customerId: r.customer_id,
      meter: r.meter,
      day: r.day,
      aggregate: r.aggregate,
      raw: r.raw,
    }));
    const aggregatesOk = mismatches.length === 0;
    return {
      month,
      ok: aggregatesOk && rows.every((r) => r.status === 'matched'),
      rows,
      aggregates: { ok: aggregatesOk, mismatches },
    };
  }
}
