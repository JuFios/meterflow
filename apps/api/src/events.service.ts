import { BadRequestException, Injectable } from '@nestjs/common';
import type { DecimalString, UsageEvent } from '@meterflow/billing-core';
import { Db } from './db';

// The range of usage_events.quantity, numeric(20, 6): anything else would be rounded or overflow in Postgres.
const QUANTITY_PATTERN = /^\d{1,14}(\.\d{1,6})?$/;
// A JSON number arrives as a double, which keeps any decimal of up to 15 significant digits exactly;
// a longer one may already have been changed (99999999999999.99 arrives as 99999999999999.98).
const MAX_SIGNIFICANT_DIGITS = 15;

const STRICT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isExactQuantity(quantity: number): boolean {
  const text = String(quantity);
  return QUANTITY_PATTERN.test(text) && text.replace('.', '').replace(/^0+/, '').length <= MAX_SIGNIFICANT_DIGITS;
}

function validate(e: Partial<UsageEvent>, index: number): UsageEvent {
  const bad = (msg: string) => new BadRequestException(`events[${index}]: ${msg}`);
  if (typeof e.idempotencyKey !== 'string' || !e.idempotencyKey || e.idempotencyKey.length > 128) throw bad('idempotencyKey');
  if (typeof e.customerId !== 'string' || !/^[0-9a-f-]{36}$/i.test(e.customerId)) throw bad('customerId');
  if (typeof e.meter !== 'string' || !e.meter || e.meter.length > 64) throw bad('meter');
  if (typeof e.quantity !== 'number' || !(e.quantity > 0) || !isExactQuantity(e.quantity)) {
    throw bad('quantity must be a positive number with at most 14 integer, 6 fractional and 15 significant digits');
  }
  if (typeof e.occurredAt !== 'string' || Number.isNaN(Date.parse(e.occurredAt))) throw bad('occurredAt');
  return e as UsageEvent;
}

@Injectable()
export class EventsService {
  constructor(private readonly db: Db) {}

  async ingest(tenantId: string, raw: unknown[]): Promise<{ accepted: number; duplicates: number }> {
    let accepted = 0;
    let duplicates = 0;
    const candidateIds = new Set<string>();
    for (const item of raw) {
      const id = (item as Partial<UsageEvent> | null)?.customerId;
      if (typeof id === 'string' && STRICT_UUID.test(id)) candidateIds.add(id.toLowerCase());
    }
    const known = await this.db.withTenant(tenantId, (q) =>
      q.query<{ id: string }>(`SELECT id FROM customers WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [
        tenantId,
        [...candidateIds],
      ]),
    );
    const knownIds = new Set(known.rows.map((r) => r.id.toLowerCase()));
    for (let i = 0; i < raw.length; i++) {
      const e = validate(raw[i] as Partial<UsageEvent>, i);
      if (!knownIds.has(e.customerId.toLowerCase())) throw new BadRequestException(`events[${i}]: unknown customer`);
      // The unique constraint on (tenant_id, idempotency_key) decides: of any number of racing inserts of one
      // key exactly one stores a row; the others wait for it to commit and then insert nothing.
      const inserted = await this.db.withTenant(tenantId, (q) =>
        q.query(
          `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (tenant_id, idempotency_key) DO NOTHING`,
          [tenantId, e.idempotencyKey, e.customerId, e.meter, String(e.quantity), e.occurredAt],
        ),
      );
      if (inserted.rowCount === 1) accepted++;
      else duplicates++;
    }
    return { accepted, duplicates };
  }

  async usage(tenantId: string, customerId: string, from: Date, to: Date): Promise<Record<string, DecimalString>> {
    const { rows } = await this.db.withTenant(tenantId, (q) =>
      q.query<{ meter: string; quantity: string }>(
        `SELECT meter, trim_scale(sum(quantity))::text AS quantity FROM usage_events
          WHERE tenant_id = $1 AND customer_id = $2 AND occurred_at >= $3 AND occurred_at < $4
          GROUP BY meter`,
        [tenantId, customerId, from, to],
      ),
    );
    return Object.fromEntries(rows.map((r) => [r.meter, r.quantity]));
  }
}
