'use client';

import Link from 'next/link';
import { useState } from 'react';
import { api, ApiError } from '../api';
import { formatCents, formatDay } from '../lib/format';
import { ErrorText, ResourceView } from '../lib/states';
import { useResource } from '../lib/use-resource';

interface Invoice {
  id: string;
  customer_id: string;
  period_start: string;
  total_cents: string;
  status: string;
}

export default function InvoicesPage() {
  const invoices = useResource<Invoice[]>('/v1/invoices');
  const [month, setMonth] = useState('2026-11');
  const [runError, setRunError] = useState<ApiError | null>(null);

  return (
    <>
      <h1>Invoices</h1>
      <input value={month} onChange={(e) => setMonth(e.target.value)} />
      <button
        onClick={async () => {
          try {
            await api('/v1/invoices/run', { method: 'POST', body: JSON.stringify({ month }) });
            setRunError(null);
            invoices.reload();
          } catch (err) {
            setRunError(err instanceof ApiError ? err : new ApiError(0, 'The API cannot be reached.'));
          }
        }}
      >
        Run billing
      </button>
      <ErrorText error={runError} />
      <ResourceView resource={invoices} isEmpty={(list) => list.length === 0} empty={<p>No invoices yet.</p>}>
        {(list) => (
          <ul>
            {list.map((i) => (
              <li key={i.id}>
                <Link href={`/invoices/${i.id}`}>#{i.id}</Link> — {formatDay(i.period_start)} —{' '}
                {formatCents(i.total_cents)} — {i.status}
              </li>
            ))}
          </ul>
        )}
      </ResourceView>
    </>
  );
}
