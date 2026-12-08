import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { monthPeriod, parsePlan, ratePeriod } from '@meterflow/billing-core';
import type { Segment } from '@meterflow/billing-core';
import { Db } from './db';
import { EventsService } from './events.service';
import { lockPeriodExclusive } from './period-lock';

export type DocumentStatus = 'draft' | 'issued' | 'void';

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
  ) {}

  /**
   * Bills every customer with a subscription in a month, e.g. "2026-11", segment by segment: each subscription
   * segment of the month is billed with proration and its own usage. A month that has not ended yet gets a draft that
   * every run rebuilds from the usage so far; nothing is announced for a draft. Once the month has ended, the run
   * issues the draft in the same transaction that writes its lines and its outbox message, and an issued invoice
   * is never touched again. Whether the month has ended is decided by the database clock.
   * Each customer is one transaction: a failure leaves the customers already committed as they are, and running
   * again completes the rest. The database enforces the lifecycle, so no code path can rewrite an issued invoice.
   */
  async run(tenantId: string, month: string): Promise<RunResult> {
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
        await lockPeriodExclusive(q, tenantId, start);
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
          const usage = await this.events.usageIn(
            q,
            tenantId,
            customerId,
            segStart.toISOString(),
            segEnd.toISOString(),
          );
          segments.push({ plan: parsePlan(row.definition), start: segStart, end: segEnd, usage });
        }
        // Usage of meters a segment's plan does not price is not billed; reconciliation reports it.
        const rated = ratePeriod(period, segments);
        await q.query(
          `INSERT INTO invoices (tenant_id, customer_id, period_start, period_end, total_cents, status)
           VALUES ($1, $2, $3, $4, 0, 'draft')
           ON CONFLICT (tenant_id, customer_id, period_start) WHERE status <> 'void' DO NOTHING`,
          [tenantId, customerId, period.start, period.end],
        );
        // The row lock serialises runs of the same customer and month and keeps a concurrent void out.
        const current = await q.query<{ id: string; status: DocumentStatus }>(
          `SELECT id, status FROM invoices
            WHERE tenant_id = $1 AND customer_id = $2 AND period_start = $3 AND status <> 'void' FOR UPDATE`,
          [tenantId, customerId, period.start],
        );
        // Voided between the insert and the lock by a concurrent request; the next run bills the period again.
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
      results.push(result);
    }
    return { month, invoiceIds: results.map((r) => r.invoiceId), adjustmentIds: [], results };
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
        customer_id: string;
        period_start: Date;
        total_cents: string;
      }>(
        `SELECT id, status, customer_id, period_start, total_cents FROM invoices
          WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, id],
      );
      // Another tenant's invoice is reported exactly like a missing one, so its existence does not leak.
      if (found.rows.length === 0) throw new NotFoundException();
      const invoice = found.rows[0];
      if (invoice.status === 'draft') throw new ConflictException('only an issued invoice can be voided');
      if (invoice.status === 'void') throw new ConflictException('the invoice is already void');
      await q.query(`UPDATE invoices SET status = 'void', voided_at = now() WHERE tenant_id = $1 AND id = $2`, [
        tenantId,
        id,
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
          voidedAdjustmentIds: [],
        }),
      ]);
      return { id: invoiceId, status: 'void' as const, voidedAdjustmentIds: [] };
    });
  }

  async list(tenantId: string) {
    const { rows } = await this.db.withTenant(tenantId, (q) =>
      q.query(
        `SELECT id, customer_id, period_start, period_end, total_cents, status, issued_at, voided_at FROM invoices
          WHERE tenant_id = $1 ORDER BY id DESC LIMIT 200`,
        [tenantId],
      ),
    );
    return rows;
  }

  async get(tenantId: string, id: string) {
    const { rows } = await this.db.withTenant(tenantId, (q) =>
      q.query(
        `SELECT id, customer_id, period_start, period_end, total_cents, status, issued_at, voided_at, created_at
           FROM invoices WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      ),
    );
    // Another tenant's invoice is reported exactly like a missing one, so its existence does not leak.
    if (rows.length === 0) throw new NotFoundException();
    const lines = await this.db.withTenant(tenantId, (q) =>
      q.query(
        `SELECT kind, description, meter, plan_id, segment_start, segment_end, quantity, amount_cents
           FROM invoice_lines WHERE tenant_id = $1 AND invoice_id = $2 ORDER BY id`,
        [tenantId, id],
      ),
    );
    return { ...rows[0], lines: lines.rows };
  }
}
