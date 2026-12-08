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

// The quantity as exact decimal text, or null. A decimal string is taken as written (the exact form); a JSON number only
// if its text has at most 15 significant digits, because JSON parsing has already turned it into a double.
function quantityText(quantity: unknown): string | null {
  if (typeof quantity === 'string') {
    return QUANTITY_PATTERN.test(quantity) && /[1-9]/.test(quantity) ? quantity : null;
  }
  if (typeof quantity !== 'number' || !(quantity > 0)) return null;
  const text = String(quantity);
  if (!QUANTITY_PATTERN.test(text)) return null;
  return text.replace('.', '').replace(/^0+/, '').length <= MAX_SIGNIFICANT_DIGITS ? text : null;
}

// Postgres text cannot hold U+0000.
// A lone surrogate is not valid UTF-8; it would reach Postgres as U+FFFD and merge different keys into one.
const LONE_SURROGATE = /\p{Cs}/u;

function isBoundedText(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= max &&
    !value.includes('\u0000') &&
    !LONE_SURROGATE.test(value)
  );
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
  invalid_idempotency_key: 'idempotencyKey must be valid Unicode text of 1 to 128 UTF-16 code units, without NUL',
  invalid_customer_id: 'customerId must be a UUID',
  invalid_meter: 'meter must be valid Unicode text of 1 to 64 UTF-16 code units, without NUL',
  invalid_quantity:
    'quantity must be a positive decimal string with at most 14 integer and 6 fractional digits ("1.5"), ' +
    'or a JSON number with at most 15 significant digits',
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
  const quantity = quantityText(e.quantity);
  if (quantity === null) return invalid('invalid_quantity');
  if (!isInstant(e.occurredAt)) return invalid('invalid_occurred_at');
  return {
    ok: true,
    event: {
      idempotencyKey: e.idempotencyKey,
      customerId: e.customerId.toLowerCase(),
      meter: e.meter,
      quantity,
      occurredAt: e.occurredAt,
    },
  };
}
