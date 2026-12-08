import { instantMicros, isInstant } from '../src/instant';

describe('isInstant', () => {
  it.each([
    '2026-11-30T23:30:00Z',
    '2028-02-29T12:00:00Z',
    '2000-02-29T00:00:00Z',
    '2026-12-01T01:30:00+02:00',
    '2026-11-30T23:30:00.123456+05:45',
    '2026-11-30t23:30:00z',
    '2026-11-01T00:00:00+14:00',
    '2026-11-01T00:00:00-12:00',
    '0001-01-01T00:00:00Z',
    '9999-12-31T23:59:59Z',
  ])('accepts %j', (text) => {
    expect(isInstant(text)).toBe(true);
  });

  it.each([
    '2026-11-30T23:30:00',
    '2026-11-30',
    '2026-02-29T00:00:00Z',
    '1900-02-29T00:00:00Z',
    '2026-04-31T00:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-11-30T24:00:00Z',
    '2026-11-30T23:60:00Z',
    '2026-11-30T23:59:60Z',
    '2026-11-30T23:30:00.1234567Z',
    '2026-11-30T23:30:00.Z',
    '2026-11-30 23:30:00Z',
    '+2026-11-30T23:30:00Z',
    '0000-01-01T00:00:00Z',
    '2026-11-01T00:00:00+14:01',
    '2026-11-01T00:00:00+16:00',
    '2026-11-01T00:00:00-23:59',
    '2026-11-01T00:00:00+05:60',
    ' 2026-11-30T23:30:00Z',
    '2026-11-30T23:30:00Z\n',
    undefined,
    null,
    1764545400000,
  ])('rejects %j', (value) => {
    expect(isInstant(value)).toBe(false);
  });
});

describe('instantMicros', () => {
  it('counts microseconds since the epoch exactly', () => {
    expect(instantMicros('1970-01-01T00:00:00Z')).toBe(0n);
    expect(instantMicros('1970-01-01T00:00:00.000001Z')).toBe(1n);
    expect(instantMicros('0001-01-01T00:00:00Z')).toBe(-62135596800000000n);
    expect(instantMicros('2026-11-30T23:30:00Z')).toBe(BigInt(Date.parse('2026-11-30T23:30:00Z')) * 1000n);
  });

  it('applies the offset', () => {
    expect(instantMicros('2026-12-01T01:30:00+02:00')).toBe(instantMicros('2026-11-30T23:30:00Z'));
  });

  it('keeps the fraction', () => {
    expect(instantMicros('2026-11-30T23:30:00.5Z') - instantMicros('2026-11-30T23:30:00Z')).toBe(500000n);
  });

  it('throws RangeError for a text without an offset', () => {
    expect(() => instantMicros('2026-11-30T23:30:00')).toThrow(RangeError);
  });
});
