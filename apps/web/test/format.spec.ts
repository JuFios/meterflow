import { compareDecimals, formatCents, formatDay, formatUtc } from '../app/lib/format';

describe('formatCents', () => {
  it('formats amounts beyond 2^53 exactly', () => {
    expect(formatCents('9007199254740993')).toBe('$90,071,992,547,409.93');
  });

  it('formats negative amounts with the sign before the currency symbol', () => {
    expect(formatCents('-495')).toBe('-$4.95');
    expect(formatCents(-100000n)).toBe('-$1,000.00');
  });

  it('pads small amounts', () => {
    expect(formatCents('5')).toBe('$0.05');
    expect(formatCents('0')).toBe('$0.00');
  });

  it('rejects anything that is not an integer', () => {
    expect(() => formatCents('1.5')).toThrow();
    expect(() => formatCents('')).toThrow();
    expect(() => formatCents('abc')).toThrow();
  });
});

describe('formatUtc', () => {
  it('shows the instant in UTC whatever the offset of the input', () => {
    expect(formatUtc('2026-12-01T00:30:00+05:45')).toBe('2026-11-30 18:45 UTC');
  });
});

describe('formatDay', () => {
  it('shows the UTC calendar day', () => {
    expect(formatDay('2026-11-30T23:00:00-02:00')).toBe('2026-12-01');
  });
});

describe('compareDecimals', () => {
  it('orders decimal strings exactly, also where doubles cannot tell them apart', () => {
    expect(compareDecimals('99999999999999.000002', '99999999999999.000001')).toBe(1);
    expect(compareDecimals('99999999999999.000001', '99999999999999.000002')).toBe(-1);
    expect(compareDecimals('2.5', '2.50')).toBe(0);
    expect(compareDecimals('10', '9.999999')).toBe(1);
    expect(compareDecimals('-1', '0.5')).toBe(-1);
  });
});
