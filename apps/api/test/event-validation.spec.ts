import { validateEvent } from '../src/event-validation';

const CUSTOMER = '00000000-0000-4000-8000-00000000a001';
const valid = {
  idempotencyKey: 'k1',
  customerId: CUSTOMER,
  meter: 'api_calls',
  quantity: 5,
  occurredAt: '2026-11-02T10:00:00Z',
};

function reasonOf(raw: unknown): string | undefined {
  const r = validateEvent(raw);
  return r.ok ? undefined : r.reason;
}

describe('validateEvent', () => {
  it.each([null, 42, 'x', []])('rejects %j as invalid_event', (raw) => {
    expect(reasonOf(raw)).toBe('invalid_event');
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['too long', 'k'.repeat(129)],
    ['containing NUL', 'a\u0000b'],
    // Postgres would store a lone surrogate as U+FFFD, so two different keys would become one.
    ['containing a lone surrogate', 'a\ud800b'],
    ['ending in a high surrogate', 'key\ud83d'],
  ])('rejects a %s idempotency key', (_label, idempotencyKey) => {
    expect(reasonOf({ ...valid, idempotencyKey })).toBe('invalid_idempotency_key');
  });

  it('rejects a customer id that is not a UUID', () => {
    expect(reasonOf({ ...valid, customerId: 'not-a-uuid' })).toBe('invalid_customer_id');
  });

  it.each([
    ['empty', ''],
    ['too long', 'm'.repeat(65)],
    ['containing NUL', 'api\u0000calls'],
    ['containing a lone surrogate', 'api\udc00calls'],
  ])('rejects a %s meter', (_label, meter) => {
    expect(reasonOf({ ...valid, meter })).toBe('invalid_meter');
  });

  it.each([
    0,
    -1,
    1e15,
    1e-7,
    '0',
    '0.000000',
    '-1',
    '1e3',
    ' 1',
    '1 ',
    '1.',
    '.5',
    '+1',
    '100000000000000',
    '1.0000001',
    '',
    null,
    true,
  ])('rejects the quantity %j', (quantity) => {
    expect(reasonOf({ ...valid, quantity })).toBe('invalid_quantity');
  });

  // JSON texts a client may send. JSON.parse turns each into a double with fewer digits than were sent
  // (12345678901234, 1, 0.3), so the server never sees what the client meant.
  it.each(['12345678901234.000001', '1.0000000000000001', '0.30000000000000001'])(
    'rejects the JSON number %s instead of storing it changed',
    (json) => {
      expect(reasonOf({ ...valid, quantity: JSON.parse(json) as number })).toBe('invalid_quantity');
    },
  );

  it.each([
    ['0.000001', '0.000001'],
    ['1.50', '1.50'],
    ['99999999999999.999999', '99999999999999.999999'],
    [0.000001, '0.000001'],
    [1.5, '1.5'],
    [99999999999999.9, '99999999999999.9'],
  ])('accepts the quantity %j as the decimal text %j', (quantity, text) => {
    const r = validateEvent({ ...valid, quantity });
    expect(r.ok && r.event.quantity).toBe(text);
  });

  it.each([undefined, 'not a date', '2026-11-30T23:30:00', '2026-02-30T00:00:00Z'])('rejects the occurredAt %j', (occurredAt) => {
    expect(reasonOf({ ...valid, occurredAt })).toBe('invalid_occurred_at');
  });

  it('accepts a key with characters outside the Basic Multilingual Plane', () => {
    expect(validateEvent({ ...valid, idempotencyKey: 'order-\u{1F600}' }).ok).toBe(true);
  });

  it('normalises a valid event', () => {
    const r = validateEvent({ ...valid, customerId: CUSTOMER.toUpperCase() });
    expect(r).toEqual({
      ok: true,
      event: { idempotencyKey: 'k1', customerId: CUSTOMER, meter: 'api_calls', quantity: '5', occurredAt: '2026-11-02T10:00:00Z' },
    });
  });
});
