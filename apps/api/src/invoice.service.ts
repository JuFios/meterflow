import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { adjustmentLines, monthPeriod, parsePlan, ratePeriod } from '@meterflow/billing-core';
import type { BilledLine, Period, RatedDocument, Segment } from '@meterflow/billing-core';
import { Db, Queryable } from './db';
import { EventsService } from './events.service';
import { Metrics } from './metrics';
import { lockPeriodExclusive } from './period-lock';

export type DocumentStatus = 'draft' | 'issued' | 'void';

export interface RunOptions {
  /**
   * Leaves out a customer whose regular invoice of the month was voided and not billed again. Billing such a month
   * again is the tenant's decision, so the automatic month close sets this; a run requested through the API does not.
   */
  leaveVoided?: boolean;
  /** What started the run, for its metrics: a request to the API (the default) or the month close. */
  trigger?: 'api' | 'month_close';
}

export interface RunResult {
  month: string;
  invoiceIds: number[];
  adjustmentIds: number[];
  results: { customerId: string; invoiceId: number; status: 'draft' | 'issued' | 'already_issued' }[];
}

@Injectable()
export class InvoiceService {
  constructor(
    private readonly db: Db,
    private readonly events: EventsService,
    private readonly metrics: Metrics,
  ) {}

  /**
   * Bills every customer with a subscription in a month, e.g. "2026-11", segment by segment: each subscription
   * segment of the month is billed with proration and its own usage. A month that has not ended yet gets a draft that
   * every run rebuilds from the usage so far; nothing is announced for a draft. Once the month has ended, the run
   * issues the draft in the same transaction that writes its lines and its outbox message, and an issued invoice
   * is never touched again. Whether the month has ended is decided by the database clock.
   * Each customer is one transaction: a failure leaves the customers already committed as they are, and running
   * again completes the rest. The database enforces the lifecycle, so no code path can rewrite an issued invoice.
   * After the customers, the run turns every late-usage mark of an ended month (this month or an earlier one) into
   * an adjustment document: a separate issued invoice that carries, per usage line, the difference between what the
   * period's usage costs now and what was already billed. Each mark is its own transaction, and a mark is removed
   * by the transaction that handles it, so parallel runs create one adjustment per mark.
   */
  async run(tenantId: string, month: string, options: RunOptions = {}): Promise<RunResult> {
    const stop = this.metrics.billingRunDuration.startTimer({ trigger: options.trigger ?? 'api' });
    try {
      const result = await this.runMonth(tenantId, month, options);
      this.metrics.billingDocuments.inc(
        { kind: 'invoice' },
        result.results.filter((r) => r.status === 'issued').length,
      );
      this.metrics.billingDocuments.inc({ kind: 'adjustment' }, result.adjustmentIds.length);
      stop({ outcome: 'ok' });
      return result;
    } catch (err) {
      stop({ outcome: 'error' });
      throw err;
    }
  }

  private async runMonth(tenantId: string, month: string, options: RunOptions): Promise<RunResult> {
    const period = monthPeriod(month);
    const start = period.start.toISOString();
    const end = period.end.toISOString();
    const { customers, started, ended } = await this.db.withTenant(tenantId, async (q) => {
      const found = await q.query<{ customer_id: string }>(
        `SELECT DISTINCT customer_id FROM subscriptions s
          WHERE s.tenant_id = $1 AND s.started_at < $3 AND (s.ended_at IS NULL OR s.ended_at > $2)
          ORDER BY customer_id`,
        [tenantId, start, end],
      );
      const definitions = await q.query<{ definition: unknown }>(
        `SELECT DISTINCT ON (p.id) p.definition
           FROM subscriptions s JOIN plans p ON p.tenant_id = s.tenant_id AND p.id = s.plan_id
          WHERE s.tenant_id = $1 AND s.started_at < $3 AND (s.ended_at IS NULL OR s.ended_at > $2)
          ORDER BY p.id`,
        [tenantId, start, end],
      );
      // Check every plan before the first invoice is written, so a broken plan bills nobody.
      for (const row of definitions.rows) parsePlan(row.definition);
      const clock = await q.query<{ not_started: boolean; ended: boolean }>(
        `SELECT now() < $1::timestamptz AS not_started, now() >= $2::timestamptz AS ended`,
        [start, end],
      );
      return {
        customers: found.rows.map((r) => r.customer_id),
        started: !clock.rows[0].not_started,
        ended: clock.rows[0].ended,
      };
    });
    if (!started) throw new BadRequestException('month has not started');
    const results: RunResult['results'] = [];
    for (const customerId of customers) {
      const result = await this.db.withTenant(tenantId, async (q) => {
        // Issuing takes the month's exclusive lock, so an event of the month is either on the invoice or marked late.
        // A draft of a month still running does not: the next run recomputes it, and taking the lock would stall
        // ingestion of the month once per customer. `ended` comes from the database clock, which only moves forward.
        if (ended) await lockPeriodExclusive(q, tenantId, start);
        if (options.leaveVoided) {
          // Checked under the period lock, which a void takes too: no void commits between this check and the
          // invoice written below, so a voided customer is either seen here or voided only after this run.
          const state = await q.query<{ voided: boolean; live: boolean }>(
            `SELECT coalesce(bool_or(status = 'void'), false) AS voided, coalesce(bool_or(status <> 'void'), false) AS live
               FROM invoices
              WHERE tenant_id = $1 AND customer_id = $2 AND period_start = $3 AND kind = 'regular'`,
            [tenantId, customerId, period.start],
          );
          if (state.rows[0].voided && !state.rows[0].live) return null;
        }
        const rated = await this.rateCustomerPeriod(q, tenantId, customerId, period);
        await q.query(
          `INSERT INTO invoices (tenant_id, customer_id, period_start, period_end, total_cents, status)
           VALUES ($1, $2, $3, $4, 0, 'draft')
           ON CONFLICT (tenant_id, customer_id, period_start) WHERE kind = 'regular' AND status <> 'void' DO NOTHING`,
          [tenantId, customerId, period.start, period.end],
        );
        // The row lock serialises runs of the same customer and month and keeps a concurrent void out.
        const current = await q.query<{ id: string; status: DocumentStatus }>(
          `SELECT id, status FROM invoices
            WHERE tenant_id = $1 AND customer_id = $2 AND period_start = $3 AND kind = 'regular' AND status <> 'void'
            FOR UPDATE`,
          [tenantId, customerId, period.start],
        );
        // A guard only: a void takes the period lock, held here when the month has ended, so it cannot land between
        // the insert and this lock. A draft run holds no period lock, but a month still running has no issued
        // invoice to void. A draft run that started before the month ended and reaches a customer only after another
        // run issued and a void voided its invoice writes a new draft instead; the month close then bills it again, as
        // it would after a run by hand.
        if (current.rows.length === 0) throw new ConflictException('the invoice changed while billing; run again');
        const invoiceId = Number(current.rows[0].id);
        if (current.rows[0].status === 'issued') {
          return { customerId, invoiceId, status: 'already_issued' as const };
        }
        await q.query(`DELETE FROM invoice_lines WHERE tenant_id = $1 AND invoice_id = $2`, [tenantId, invoiceId]);
        for (const line of rated.lines) {
          await q.query(
            `INSERT INTO invoice_lines
               (tenant_id, invoice_id, kind, meter, plan_id, segment_start, segment_end, description, quantity, amount_cents)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              tenantId,
              invoiceId,
              line.kind,
              line.meter,
              line.planId,
              line.segmentStart,
              line.segmentEnd,
              line.description,
              line.quantity,
              line.amountCents.toString(),
            ],
          );
        }
        const total = rated.totalCents.toString();
        if (!ended) {
          await q.query(`UPDATE invoices SET total_cents = $3 WHERE tenant_id = $1 AND id = $2`, [
            tenantId,
            invoiceId,
            total,
          ]);
          return { customerId, invoiceId, status: 'draft' as const };
        }
        await q.query(
          `UPDATE invoices SET total_cents = $3, status = 'issued', issued_at = now() WHERE tenant_id = $1 AND id = $2`,
          [tenantId, invoiceId, total],
        );
        await q.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.issued', $2)`, [
          tenantId,
          JSON.stringify({
            invoiceId,
            kind: 'regular',
            customerId,
            periodStart: period.start.toISOString(),
            totalCents: total,
          }),
        ]);
        return { customerId, invoiceId, status: 'issued' as const };
      });
      if (result !== null) results.push(result);
    }
    const adjustmentIds = await this.adjustLatePeriods(tenantId, start);
    return { month, invoiceIds: results.map((r) => r.invoiceId), adjustmentIds, results };
  }

  /** Re-reads the customer's subscription history of the period, clips it, reads the usage and rates it. */
  private async rateCustomerPeriod(
    q: Queryable,
    tenantId: string,
    customerId: string,
    period: Period,
  ): Promise<RatedDocument> {
    const start = period.start.toISOString();
    const end = period.end.toISOString();
    const history = await q.query<{ started_at: Date; ended_at: Date | null; definition: unknown }>(
      `SELECT s.started_at, s.ended_at, p.definition
         FROM subscriptions s JOIN plans p ON p.tenant_id = s.tenant_id AND p.id = s.plan_id
        WHERE s.tenant_id = $1 AND s.customer_id = $2 AND s.started_at < $4
          AND (s.ended_at IS NULL OR s.ended_at > $3)
        ORDER BY s.started_at`,
      [tenantId, customerId, start, end],
    );
    const segments: Segment[] = [];
    for (const row of history.rows) {
      const segStart = new Date(Math.max(row.started_at.getTime(), period.start.getTime()));
      const segEnd = new Date(Math.min((row.ended_at ?? period.end).getTime(), period.end.getTime()));
      const usage = await this.events.usageIn(q, tenantId, customerId, segStart.toISOString(), segEnd.toISOString());
      segments.push({ plan: parsePlan(row.definition), start: segStart, end: segEnd, usage });
    }
    // Usage of meters a segment's plan does not price is not billed; reconciliation reports it.
    return ratePeriod(period, segments);
  }

  /** Handles every late-usage mark of a month up to the run's month; returns the ids of the adjustments created. */
  private async adjustLatePeriods(tenantId: string, runMonthStart: string): Promise<number[]> {
    const marks = await this.db.withTenant(tenantId, (q) =>
      q.query<{ customer_id: string; period_start: Date }>(
        `SELECT customer_id, period_start FROM late_periods
          WHERE tenant_id = $1 AND period_start <= $2 ORDER BY period_start, customer_id`,
        [tenantId, runMonthStart],
      ),
    );
    const ids: number[] = [];
    for (const mark of marks.rows) {
      const id = await this.adjustLatePeriod(tenantId, mark.customer_id, mark.period_start);
      if (id !== null) ids.push(id);
    }
    return ids;
  }

  private async adjustLatePeriod(tenantId: string, customerId: string, periodStart: Date): Promise<number | null> {
    return this.db.withTenant(tenantId, async (q) => {
      await lockPeriodExclusive(q, tenantId, periodStart.toISOString());
      // Another run may have handled the mark while this one waited for the lock.
      const mark = await q.query(
        `DELETE FROM late_periods WHERE tenant_id = $1 AND customer_id = $2 AND period_start = $3 RETURNING 1`,
        [tenantId, customerId, periodStart],
      );
      if (mark.rows.length === 0) return null;
      const regular = await q.query<{ id: string; period_end: Date }>(
        `SELECT id, period_end FROM invoices
          WHERE tenant_id = $1 AND customer_id = $2 AND period_start = $3 AND kind = 'regular' AND status = 'issued'
            FOR UPDATE`,
        [tenantId, customerId, periodStart],
      );
      // The invoice was voided: its period is billed in full again, which covers the late usage.
      if (regular.rows.length === 0) return null;
      const regularId = Number(regular.rows[0].id);
      const period: Period = { start: periodStart, end: regular.rows[0].period_end };
      const rated = await this.rateCustomerPeriod(q, tenantId, customerId, period);
      const billed = await q.query<{
        plan_id: string;
        segment_start: Date;
        segment_end: Date;
        meter: string;
        quantity: string;
        amount_cents: string;
      }>(
        `SELECT l.plan_id, l.segment_start, l.segment_end, l.meter, l.quantity::text AS quantity,
                l.amount_cents::text AS amount_cents
           FROM invoice_lines l JOIN invoices i ON i.tenant_id = l.tenant_id AND i.id = l.invoice_id
          WHERE l.tenant_id = $1 AND l.kind IN ('usage', 'adjustment')
            AND (i.id = $2 OR (i.adjusts_invoice_id = $2 AND i.status = 'issued'))`,
        [tenantId, regularId],
      );
      const billedLines: BilledLine[] = billed.rows.map((r) => ({
        planId: r.plan_id,
        segmentStart: r.segment_start,
        segmentEnd: r.segment_end,
        meter: r.meter,
        quantity: r.quantity,
        amountCents: BigInt(r.amount_cents),
      }));
      const lines = adjustmentLines(rated.lines, billedLines);
      if (lines.length === 0) return null;
      // Void adjustments count too: a sequence number is never reused.
      const next = await q.query<{ seq: number }>(
        `SELECT coalesce(max(seq), 0) + 1 AS seq FROM invoices WHERE tenant_id = $1 AND adjusts_invoice_id = $2`,
        [tenantId, regularId],
      );
      const inserted = await q.query<{ id: string }>(
        `INSERT INTO invoices
           (tenant_id, customer_id, period_start, period_end, total_cents, status, kind, adjusts_invoice_id, seq)
         VALUES ($1, $2, $3, $4, 0, 'draft', 'adjustment', $5, $6) RETURNING id`,
        [tenantId, customerId, periodStart, period.end, regularId, next.rows[0].seq],
      );
      const adjustmentId = Number(inserted.rows[0].id);
      let total = 0n;
      for (const line of lines) {
        total += line.amountCents;
        await q.query(
          `INSERT INTO invoice_lines
             (tenant_id, invoice_id, kind, meter, plan_id, segment_start, segment_end, description, quantity, amount_cents)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            tenantId,
            adjustmentId,
            line.kind,
            line.meter,
            line.planId,
            line.segmentStart,
            line.segmentEnd,
            line.description,
            line.quantity,
            line.amountCents.toString(),
          ],
        );
      }
      await q.query(
        `UPDATE invoices SET total_cents = $3, status = 'issued', issued_at = now() WHERE tenant_id = $1 AND id = $2`,
        [tenantId, adjustmentId, total.toString()],
      );
      await q.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'adjustment.issued', $2)`, [
        tenantId,
        JSON.stringify({
          invoiceId: adjustmentId,
          kind: 'adjustment',
          customerId,
          periodStart: periodStart.toISOString(),
          totalCents: total.toString(),
          adjustsInvoiceId: regularId,
        }),
      ]);
      return adjustmentId;
    });
  }

  /**
   * Voids an issued invoice and announces it. Its period is free again, so the next run issues a new invoice.
   * A draft was never issued and a void invoice is already void; both are refused.
   */
  async void(tenantId: string, id: string): Promise<{ id: number; status: 'void'; voidedAdjustmentIds: number[] }> {
    return this.db.withTenant(tenantId, async (q) => {
      // The period lock comes first, so the invoice's period is read without a lock to know which one to take.
      const period = await q.query<{ period_start: Date }>(
        `SELECT period_start FROM invoices WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      if (period.rows.length === 0) throw new NotFoundException();
      await lockPeriodExclusive(q, tenantId, period.rows[0].period_start.toISOString());
      const found = await q.query<{
        id: string;
        status: DocumentStatus;
        kind: 'regular' | 'adjustment';
        customer_id: string;
        period_start: Date;
        total_cents: string;
      }>(
        `SELECT id, status, kind, customer_id, period_start, total_cents FROM invoices
          WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, id],
      );
      // Another tenant's invoice is reported exactly like a missing one, so its existence does not leak.
      if (found.rows.length === 0) throw new NotFoundException();
      const invoice = found.rows[0];
      if (invoice.kind === 'adjustment') {
        throw new ConflictException('an adjustment cannot be voided on its own; void its invoice');
      }
      if (invoice.status === 'draft') throw new ConflictException('only an issued invoice can be voided');
      if (invoice.status === 'void') throw new ConflictException('the invoice is already void');
      // Adjustments first: the database refuses to void an invoice while one of its adjustments is not void.
      const adjustments = await q.query<{ id: string }>(
        `UPDATE invoices SET status = 'void', voided_at = now()
          WHERE tenant_id = $1 AND adjusts_invoice_id = $2 AND status = 'issued' RETURNING id`,
        [tenantId, id],
      );
      const voidedAdjustmentIds = adjustments.rows.map((r) => Number(r.id)).sort((a, b) => a - b);
      await q.query(`UPDATE invoices SET status = 'void', voided_at = now() WHERE tenant_id = $1 AND id = $2`, [
        tenantId,
        id,
      ]);
      // The period is billed again in full, so a pending mark for it is obsolete.
      await q.query(`DELETE FROM late_periods WHERE tenant_id = $1 AND customer_id = $2 AND period_start = $3`, [
        tenantId,
        invoice.customer_id,
        invoice.period_start,
      ]);
      const invoiceId = Number(invoice.id);
      await q.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.voided', $2)`, [
        tenantId,
        JSON.stringify({
          invoiceId,
          kind: 'regular',
          customerId: invoice.customer_id,
          periodStart: invoice.period_start.toISOString(),
          totalCents: invoice.total_cents,
          voidedAdjustmentIds,
        }),
      ]);
      return { id: invoiceId, status: 'void' as const, voidedAdjustmentIds };
    });
  }

  /** The tenant's documents, newest first, `limit` at a time; `before` is the id of the last one seen. */
  async list(tenantId: string, page: { before?: string; limit: number }) {
    const { rows } = await this.db.withTenant(tenantId, (q) =>
      q.query(
        `SELECT id, customer_id, period_start, period_end, total_cents, status, issued_at, voided_at, kind,
                adjusts_invoice_id, seq
           FROM invoices WHERE tenant_id = $1 AND ($2::bigint IS NULL OR id < $2::bigint)
          ORDER BY id DESC LIMIT $3`,
        [tenantId, page.before ?? null, page.limit],
      ),
    );
    return rows;
  }

  /** One read-only snapshot, so the invoice, its lines and its adjustments are read as of the same moment. */
  async get(tenantId: string, id: string) {
    return this.db.withTenant(
      tenantId,
      async (q) => {
        const { rows } = await q.query(
          `SELECT id, customer_id, period_start, period_end, total_cents, status, issued_at, voided_at, created_at,
                  kind, adjusts_invoice_id, seq
             FROM invoices WHERE tenant_id = $1 AND id = $2`,
          [tenantId, id],
        );
        // Another tenant's invoice is reported exactly like a missing one, so its existence does not leak.
        if (rows.length === 0) throw new NotFoundException();
        const lines = await q.query(
          `SELECT kind, description, meter, plan_id, segment_start, segment_end, quantity, amount_cents
             FROM invoice_lines WHERE tenant_id = $1 AND invoice_id = $2 ORDER BY id`,
          [tenantId, id],
        );
        if (rows[0].kind === 'adjustment') return { ...rows[0], lines: lines.rows };
        const adjustments = await q.query(
          `SELECT id, seq, status, total_cents, issued_at, voided_at FROM invoices
            WHERE tenant_id = $1 AND adjusts_invoice_id = $2 ORDER BY seq`,
          [tenantId, id],
        );
        return { ...rows[0], lines: lines.rows, adjustments: adjustments.rows };
      },
      { readOnlySnapshot: true },
    );
  }
}
