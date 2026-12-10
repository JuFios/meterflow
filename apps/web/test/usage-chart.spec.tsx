import { render, screen } from '@testing-library/react';
import { monthRange } from '../app/lib/months';
import { UsageChart } from '../app/lib/usage-chart';

const days = monthRange('2026-11').days;
const rows = [
  { day: '2026-11-03', meter: 'api_calls', quantity: '1234.500001' },
  { day: '2026-11-04', meter: 'api_calls', quantity: '617.25' },
  { day: '2026-11-04', meter: 'storage_gb', quantity: '9' },
];

function heightOf(container: HTMLElement, day: string): number {
  const rect = Array.from(container.querySelectorAll('rect')).find(
    (r) => r.querySelector('title')?.textContent?.startsWith(`${day}:`),
  );
  return Number(rect?.getAttribute('height'));
}

describe('usage chart', () => {
  it('draws one proportional bar per day', () => {
    const { container } = render(<UsageChart days={days} rows={rows} meter="api_calls" />);
    expect(container.querySelectorAll('rect')).toHaveLength(30);
    const max = heightOf(container, '2026-11-03');
    expect(max).toBeGreaterThan(0);
    expect(Math.abs(heightOf(container, '2026-11-04') / max - 0.5)).toBeLessThan(0.01);
    expect(heightOf(container, '2026-11-01')).toBe(0);
    expect(screen.getByText('2026-11-03: 1234.500001 api_calls')).toBeTruthy();
    expect(screen.getByText('2026-11-01: 0 api_calls')).toBeTruthy();
    expect(container.textContent).not.toContain('storage_gb');
  });

  it('labels the exact maximum where doubles cannot tell the largest value apart', () => {
    const close = [
      { day: '2026-11-01', meter: 'api_calls', quantity: '99999999999999.000001' },
      { day: '2026-11-02', meter: 'api_calls', quantity: '99999999999999.000002' },
    ];
    render(<UsageChart days={days} rows={close} meter="api_calls" />);
    expect(screen.getByText('max 99999999999999.000002')).toBeTruthy();
  });

  it('shows a meter name with HTML as text', () => {
    const meter = '<script>alert(1)</script>';
    const { container } = render(
      <UsageChart days={days} rows={[{ day: '2026-11-03', meter, quantity: '5' }]} meter={meter} />,
    );
    expect(screen.getByText(`2026-11-03: 5 ${meter}`)).toBeTruthy();
    expect(container.querySelector('script')).toBeNull();
  });

  it('says so when there is no usage', () => {
    const { container } = render(<UsageChart days={days} rows={[]} meter="api_calls" />);
    expect(screen.getByText('No usage in this month.')).toBeTruthy();
    expect(container.querySelector('svg')).toBeNull();
  });
});
