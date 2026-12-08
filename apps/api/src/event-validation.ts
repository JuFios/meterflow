import { isInstant } from './instant';

export type EventStatus = 'accepted' | 'duplicate' | 'conflict' | 'rejected';

export type RejectReason =
  | 'invalid_event'
  | 'invalid_idempotency_key'
  | 'invalid_customer_id'
  | 'invalid_meter'
  | 'invalid_quantity'
  | 'invalid_occurred_at'
  | 'occurred_at_in_future'
  | 'unknown_customer'
  | 'no_active_subscription'
  | 'meter_not_in_plan';

export interface EventResult {
  index: number;
  idempotencyKey?: string;
  status: EventStatus;
  reason?: RejectReason;
  message?: string;
}

export interface IngestResult {
  accepted: number;
  duplicates: number;
  conflicts: number;
  rejected: number;
  results: EventResult[];
}

export interface ValidEvent {
  idempotencyKey: string;
  /** Lower-case. */
  customerId: string;
  meter: string;
  /** Decimal text. */
  quantity: string;
  /** The client's text, unchanged. */
  occurredAt: string;
}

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

// Postgres text cannot hold U+0000.
function isBoundedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= max && !value.includes('\u0000');
}

export function isValidIdempotencyKey(value: unknown): value is string {
  return isBoundedText(value, 128);
}

type ShapeReason = Extract<
  RejectReason,
  'invalid_event' | 'invalid_idempotency_key' | 'invalid_customer_id' | 'invalid_meter' | 'invalid_quantity' | 'invalid_occurred_at'
>;

const MESSAGES: Record<ShapeReason, string> = {
  invalid_event: 'event must be an object',
  invalid_idempotency_key: 'idempotencyKey must be a string of 1 to 128 characters without NUL',
  invalid_customer_id: 'customerId must be a UUID',
  invalid_meter: 'meter must be a string of 1 to 64 characters without NUL',
  invalid_quantity: 'quantity must be a positive number with at most 14 integer, 6 fractional and 15 significant digits',
  invalid_occurred_at: 'occurredAt must be an RFC 3339 date-time with an offset, e.g. 2026-11-30T23:30:00Z',
};

type Invalid = { ok: false; reason: RejectReason; message: string };
const invalid = (reason: ShapeReason): Invalid => ({
  ok: false,
  reason,
  message: MESSAGES[reason],
});

export function validateEvent(raw: unknown): { ok: true; event: ValidEvent } | Invalid {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return invalid('invalid_event');
  const e = raw as Record<string, unknown>;
  if (!isValidIdempotencyKey(e.idempotencyKey)) return invalid('invalid_idempotency_key');
  if (typeof e.customerId !== 'string' || !STRICT_UUID.test(e.customerId)) return invalid('invalid_customer_id');
  if (!isBoundedText(e.meter, 64)) return invalid('invalid_meter');
  if (typeof e.quantity !== 'number' || !(e.quantity > 0) || !isExactQuantity(e.quantity)) {
    return invalid('invalid_quantity');
  }
  if (!isInstant(e.occurredAt)) return invalid('invalid_occurred_at');
  return {
    ok: true,
    event: {
      idempotencyKey: e.idempotencyKey,
      customerId: e.customerId.toLowerCase(),
      meter: e.meter,
      quantity: String(e.quantity),
      occurredAt: e.occurredAt,
    },
  };
}
