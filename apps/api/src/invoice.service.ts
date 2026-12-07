import { Injectable, NotFoundException } from '@nestjs/common';
import { periodFor, ratePlan, type Plan } from '@meterflow/billing-core';
import { Db } from './db';
import { EventsService } from './events.service';

@Injectable()
export class InvoiceService {
  constructor(
    private readonly db: Db,
    private readonly events: EventsService,
  ) {}

  /** Generates one invoice per subscribed customer for the month, e.g. "2026-11". */
  async run(tenantId: string, month: string): Promise<{ invoiceIds: number[] }> {
    const period = periodFor(new Date(`${month}-15T12:00:00`));
    const { rows: subs } = await this.db.pool.query<{ customer_id: string; plan_id: string; definition: Plan }>(
      `SELECT s.customer_id, s.plan_id, p.definition
         FROM subscriptions s JOIN plans p ON p.tenant_id = s.tenant_id AND p.id = s.plan_id
        WHERE s.tenant_id = $1 AND s.ended_at IS NULL`,
      [tenantId],
    );
    const invoiceIds: number[] = [];
    for (const sub of subs) {
      const usage = await this.events.usage(tenantId, sub.customer_id, period.start, period.end);
      const rated = ratePlan(sub.definition, usage);
      const inv = await this.db.pool.query<{ id: string }>(
        `INSERT INTO invoices (tenant_id, customer_id, period_start, period_end, total_cents, status)
         VALUES ($1, $2, $3, $4, $5, 'final') RETURNING id`,
        [tenantId, sub.customer_id, period.start, period.end, rated.totalCents.toString()],
      );
      const id = Number(inv.rows[0].id);
      for (const line of rated.lines) {
        await this.db.pool.query(
          `INSERT INTO invoice_lines (invoice_id, description, quantity, amount_cents) VALUES ($1, $2, $3, $4)`,
          [id, line.description, line.quantity, line.amountCents.toString()],
        );
      }
      await this.db.pool.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.finalized', $2)`, [
        tenantId,
        JSON.stringify({ invoiceId: id, customerId: sub.customer_id, totalCents: rated.totalCents.toString() }),
      ]);
      invoiceIds.push(id);
    }
    return { invoiceIds };
  }

  async list(tenantId: string) {
    const { rows } = await this.db.pool.query(
      `SELECT id, customer_id, period_start, period_end, total_cents, status FROM invoices
        WHERE tenant_id = $1 ORDER BY id DESC LIMIT 200`,
      [tenantId],
    );
    return rows;
  }

  async get(_tenantId: string, id: number) {
    const { rows } = await this.db.pool.query(`SELECT * FROM invoices WHERE id = $1`, [id]);
    if (rows.length === 0) throw new NotFoundException();
    const lines = await this.db.pool.query(`SELECT description, quantity, amount_cents FROM invoice_lines WHERE invoice_id = $1`, [id]);
    return { ...rows[0], lines: lines.rows };
  }
}
