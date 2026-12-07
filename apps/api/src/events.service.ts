import { BadRequestException, Injectable } from '@nestjs/common';
import type { DecimalString, UsageEvent } from '@meterflow/billing-core';
import { Db } from './db';

function validate(e: Partial<UsageEvent>, index: number): UsageEvent {
  const bad = (msg: string) => new BadRequestException(`events[${index}]: ${msg}`);
  if (typeof e.idempotencyKey !== 'string' || !e.idempotencyKey || e.idempotencyKey.length > 128) throw bad('idempotencyKey');
  if (typeof e.customerId !== 'string' || !/^[0-9a-f-]{36}$/i.test(e.customerId)) throw bad('customerId');
  if (typeof e.meter !== 'string' || !e.meter || e.meter.length > 64) throw bad('meter');
  if (typeof e.quantity !== 'number' || !Number.isFinite(e.quantity) || e.quantity <= 0) throw bad('quantity');
  if (typeof e.occurredAt !== 'string' || Number.isNaN(Date.parse(e.occurredAt))) throw bad('occurredAt');
  return e as UsageEvent;
}

@Injectable()
export class EventsService {
  constructor(private readonly db: Db) {}

  async ingest(tenantId: string, raw: unknown[]): Promise<{ accepted: number; duplicates: number }> {
    let accepted = 0;
    let duplicates = 0;
    for (let i = 0; i < raw.length; i++) {
      const e = validate(raw[i] as Partial<UsageEvent>, i);
      const existing = await this.db.pool.query(
        `SELECT 1 FROM usage_events WHERE tenant_id = $1 AND idempotency_key = $2`,
        [tenantId, e.idempotencyKey],
      );
      if (existing.rowCount) {
        duplicates++;
        continue;
      }
      await this.db.pool.query(
        `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [tenantId, e.idempotencyKey, e.customerId, e.meter, e.quantity, e.occurredAt],
      );
      accepted++;
    }
    return { accepted, duplicates };
  }

  async usage(tenantId: string, customerId: string, from: Date, to: Date): Promise<Record<string, DecimalString>> {
    const { rows } = await this.db.pool.query<{ meter: string; quantity: number }>(
      `SELECT meter, quantity FROM usage_events
        WHERE tenant_id = $1 AND customer_id = $2 AND occurred_at >= $3 AND occurred_at <= $4`,
      [tenantId, customerId, from, to],
    );
    const totals: Record<string, number> = {};
    for (const r of rows) totals[r.meter] = (totals[r.meter] ?? 0) + r.quantity;
    return Object.fromEntries(Object.entries(totals).map(([meter, total]) => [meter, String(total)]));
  }
}
