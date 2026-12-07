import {
  decAdd,
  decCeilDiv,
  decCompare,
  decMin,
  decMul,
  decSub,
  divRoundHalfAwayFromZero,
  formatDecimal,
  InvalidDecimalError,
  parseDecimal,
  roundToCents,
  sumDecimals,
} from '../src/decimal';

const d = parseDecimal;
const f = formatDecimal;

describe('decimal', () => {
  it.each([
    ['1.50', '1.5'],
    ['0.000', '0'],
    ['-0.0', '0'],
    ['-0', '0'],
    ['007', '7'],
    ['-12.340', '-12.34'],
    ['0.5', '0.5'],
    ['-0.05', '-0.05'],
    ['123', '123'],
  ])('canonical round trip %s -> %s', (input, expected) => {
    expect(f(d(input))).toBe(expected);
  });

  it.each([
    [''],
    ['.5'],
    ['5.'],
    ['1e3'],
    ['+1'],
    [' 1'],
    ['1 '],
    ['1,5'],
    ['NaN'],
    ['-'],
    ['1'.padEnd(31, '0')],
    ['0.' + '1'.repeat(19)],
    [0.1 as unknown as string],
  ])('parseDecimal rejects %p', (input) => {
    expect(() => d(input)).toThrow(InvalidDecimalError);
  });

  it('accepts the documented limits', () => {
    expect(f(d('9'.repeat(30)))).toBe('9'.repeat(30));
    expect(f(d('0.' + '1'.repeat(18)))).toBe('0.' + '1'.repeat(18));
  });

  it('does basic exact arithmetic', () => {
    expect(f(decAdd(d('0.1'), d('0.2')))).toBe('0.3');
    expect(f(decMul(d('0.0023'), d('900000')))).toBe('2070');
    expect(f(decSub(d('1'), d('1.000001')))).toBe('-0.000001');
    expect(f(decMul(d('-1.5'), d('2')))).toBe('-3');
  });

  it('sums independent of order', () => {
    expect(sumDecimals(['0.1', '0.2', '0.3'])).toBe('0.6');
    expect(sumDecimals(['0.1', '0.2', '0.3'])).toBe(sumDecimals(['0.3', '0.2', '0.1']));
    expect(sumDecimals([])).toBe('0');
  });

  it.each([
    ['1.005', 101n],
    ['1.004999', 100n],
    ['0.005', 1n],
    ['0.004999', 0n],
    ['-0.005', -1n],
    ['-1.005', -101n],
    ['0', 0n],
    ['2070', 207000n],
  ])('roundToCents(%s) = %s', (input, expected) => {
    expect(roundToCents(d(input))).toBe(expected);
  });

  it.each([
    [1n, 2n, 1n],
    [-1n, 2n, -1n],
    [5n, 3n, 2n],
    [-5n, 3n, -2n],
    [4n, 3n, 1n],
    [0n, 7n, 0n],
  ])('divRoundHalfAwayFromZero(%s, %s) = %s', (n, den, expected) => {
    expect(divRoundHalfAwayFromZero(n, den)).toBe(expected);
  });

  it('divRoundHalfAwayFromZero rejects non-positive divisors', () => {
    expect(() => divRoundHalfAwayFromZero(1n, 0n)).toThrow(RangeError);
    expect(() => divRoundHalfAwayFromZero(1n, -2n)).toThrow(RangeError);
  });

  it.each([
    ['101', '100', 2n],
    ['100', '100', 1n],
    ['0', '100', 0n],
    ['0.000001', '0.5', 1n],
    ['250', '0.5', 500n],
  ])('decCeilDiv(%s, %s) = %s', (a, b, expected) => {
    expect(decCeilDiv(d(a), d(b))).toBe(expected);
  });

  it('decCeilDiv rejects invalid operands', () => {
    expect(() => decCeilDiv(d('-1'), d('1'))).toThrow(RangeError);
    expect(() => decCeilDiv(d('1'), d('0'))).toThrow(RangeError);
  });

  it('compares and picks the minimum', () => {
    expect(decCompare(d('1.10'), d('1.1'))).toBe(0);
    expect(decCompare(d('-1'), d('0.5'))).toBe(-1);
    expect(decCompare(d('2'), d('1.999999'))).toBe(1);
    expect(f(decMin(d('2'), d('1.5')))).toBe('1.5');
  });
});
