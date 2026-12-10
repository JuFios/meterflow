import { currentMonth, monthRange, shiftMonth } from '../app/lib/months';

describe('months', () => {
  it.each([
    ['2026-11', 30, '2026-11-30', '2026-12-01'],
    ['2026-02', 28, '2026-02-28', '2026-03-01'],
    ['2028-02', 29, '2028-02-29', '2028-03-01'],
    ['2026-12', 31, '2026-12-31', '2027-01-01'],
  ])('lists the days of %s', (month, count, last, to) => {
    const range = monthRange(month);
    expect(range.days).toHaveLength(count);
    expect(range.days[0]).toBe(`${month}-01`);
    expect(range.days[count - 1]).toBe(last);
    expect(range.from).toBe(`${month}-01`);
    expect(range.to).toBe(to);
  });

  it('shifts across year boundaries', () => {
    expect(shiftMonth('2026-01', -1)).toBe('2025-12');
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
  });

  it('takes the UTC month of an instant', () => {
    expect(currentMonth(new Date('2026-11-30T23:30:00-05:00'))).toBe('2026-12');
  });
});
