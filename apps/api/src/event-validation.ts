import { isInstant } from './instant';
import { isUuid } from './text';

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

// The quantity as exact decimal text, or null. Only a decimal string is accepted: JSON parsing turns a JSON number into
// a double before the server sees it, so the digits the client sent cannot be checked (12345678901234.000001 arrives
// as 12345678901234).
function quantityText(quantity: unknown): string | null {
  if (typeof quantity !== 'string') return null;
  return QUANTITY_PATTERN.test(quantity) && /[1-9]/.test(quantity) ? quantity : null;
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
    'quantity must be a positive decimal string with at most 14 integer and 6 fractional digits ("1.5"); ' +
    'JSON numbers are not accepted',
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
  if (!isUuid(e.customerId)) return invalid('invalid_customer_id');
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
