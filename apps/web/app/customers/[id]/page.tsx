'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { formatDay } from '../../lib/format';
import { currentMonth, monthRange, shiftMonth } from '../../lib/months';
import { ResourceView } from '../../lib/states';
import { UsageChart } from '../../lib/usage-chart';
import { useResource } from '../../lib/use-resource';

interface Subscription {
  id: string;
  planId: string;
  startedAt: string;
  endedAt: string | null;
}

interface DailyRow {
  day: string;
  meter: string;
  quantity: string;
}

export default function CustomerPage() {
  const { id } = useParams<{ id: string }>();
  const [month, setMonth] = useState(() => currentMonth());
  const [chosenMeter, setChosenMeter] = useState('');
  const base = `/v1/customers/${encodeURIComponent(id)}`;
  const { from, to, days } = monthRange(month);

  const customer = useResource<{ id: string; name: string }>(base);
  const subscriptions = useResource<Subscription[]>(`${base}/subscriptions`);
  const totals = useResource<Record<string, string>>(`${base}/usage?from=${from}T00:00:00Z&to=${to}T00:00:00Z`);
  const daily = useResource<{ days: DailyRow[] }>(`${base}/usage/daily?from=${from}&to=${to}`);

  return (
    <>
      <p>
        <Link href="/">‹ Customers</Link>
      </p>
      <ResourceView resource={customer}>
        {(c) => <h1 style={{ overflowWrap: 'anywhere' }}>{c.name}</h1>}
      </ResourceView>

      <h2>Subscriptions</h2>
      <ResourceView resource={subscriptions} isEmpty={(list) => list.length === 0} empty={<p>No subscriptions.</p>}>
        {(list) => (
          <table>
            <thead>
              <tr>
                <th>Plan</th>
                <th>Started</th>
                <th>Ended</th>
              </tr>
            </thead>
            <tbody>
              {list.map((s) => (
                <tr key={s.id}>
                  <td>{s.planId}</td>
                  <td>{formatDay(s.startedAt)}</td>
                  <td>{s.endedAt ? formatDay(s.endedAt) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </ResourceView>

      <h2>Usage</h2>
      <p>
        <button onClick={() => setMonth(shiftMonth(month, -1))}>‹ Previous</button> <span>{month}</span>{' '}
        <button onClick={() => setMonth(shiftMonth(month, 1))}>Next ›</button>
      </p>
      <ResourceView
        resource={totals}
        isEmpty={(t) => Object.keys(t).length === 0}
        empty={<p>No usage in this month.</p>}
      >
        {(t) => (
          <table>
            <thead>
              <tr>
                <th>Meter</th>
                <th>Quantity</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(t)
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([meter, quantity]) => (
                  <tr key={meter}>
                    <td>{meter}</td>
                    <td>{quantity}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        )}
      </ResourceView>

      <h2>Daily usage</h2>
      <ResourceView resource={daily}>
        {(data) => {
          const meters = [...new Set(data.days.map((r) => r.meter))].sort();
          const meter = meters.includes(chosenMeter) ? chosenMeter : (meters[0] ?? '');
          return (
            <>
              {meters.length > 0 && (
                <select aria-label="Meter" value={meter} onChange={(e) => setChosenMeter(e.target.value)}>
                  {meters.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              )}
              <UsageChart days={days} rows={data.days} meter={meter} />
            </>
          );
        }}
      </ResourceView>
    </>
  );
}
