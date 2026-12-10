import { compareDecimals } from './format';

const WIDTH = 600;
const HEIGHT = 200;
const TOP = 20;
const BOTTOM = 20;
const PLOT = HEIGHT - TOP - BOTTOM;

export function UsageChart(props: {
  days: string[];
  rows: { day: string; meter: string; quantity: string }[];
  meter: string;
}) {
  const { days, rows, meter } = props;
  const quantities = new Map<string, string>();
  for (const r of rows) if (r.meter === meter) quantities.set(r.day, r.quantity);
  if (quantities.size === 0) return <p>No usage in this month.</p>;

  // Number() is used only for bar geometry; every displayed value is the exact string from the API.
  const values = days.map((d) => Number(quantities.get(d) ?? '0'));
  const max = Math.max(...values);
  const maxText = [...quantities.values()].reduce((a, b) => (compareDecimals(b, a) > 0 ? b : a));
  const slot = WIDTH / days.length;

  return (
    <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} width="100%" role="img" aria-label={`Daily usage of ${meter}`}>
      <text x={0} y={12} fontSize={11}>
        max {maxText}
      </text>
      <line x1={0} y1={HEIGHT - BOTTOM} x2={WIDTH} y2={HEIGHT - BOTTOM} stroke="currentColor" />
      {days.map((day, i) => {
        const height = max > 0 ? (values[i] / max) * PLOT : 0;
        return (
          <rect
            key={day}
            x={i * slot + 1}
            y={HEIGHT - BOTTOM - height}
            width={Math.max(slot - 2, 1)}
            height={height}
            fill="steelblue"
          >
            <title>{`${day}: ${quantities.get(day) ?? '0'} ${meter}`}</title>
          </rect>
        );
      })}
      <text x={0} y={HEIGHT - 4} fontSize={11}>
        {days[0]}
      </text>
      <text x={WIDTH} y={HEIGHT - 4} fontSize={11} textAnchor="end">
        {days[days.length - 1]}
      </text>
    </svg>
  );
}
