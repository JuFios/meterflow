'use client';

import Link from 'next/link';
import { useState } from 'react';
import { api } from '../api';
import { useAction } from '../lib/action';
import { formatCents } from '../lib/format';
import { currentMonth, shiftMonth } from '../lib/months';
import { ErrorText, ResourceView } from '../lib/states';
import { useResource } from '../lib/use-resource';

interface Invoice {
  id: string;
  customer_id: string;
  period_start: string;
  total_cents: string;
  status: string;
  kind: 'regular' | 'adjustment';
  adjusts_invoice_id: string | null;
  seq: number | null;
}

interface RunResult {
  invoiceIds: string[];
  adjustmentIds: string[];
  results: { status: 'draft' | 'issued' | 'already_issued' }[];
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const PAGE_SIZE = 50;
const LIST = `/v1/invoices?limit=${PAGE_SIZE}`;

export default function InvoicesPage() {
  const invoices = useResource<Invoice[]>(LIST);
  const [older, setOlder] = useState<Invoice[]>([]);
  const [exhausted, setExhausted] = useState(false);
  const customers = useResource<{ id: string; name: string }[]>('/v1/customers');
  const [month, setMonth] = useState(() => shiftMonth(currentMonth(), -1));
  const [formatError, setFormatError] = useState(false);
  const [summary, setSummary] = useState<string | null>(null);

  const names = new Map((customers.data ?? []).map((c) => [c.id, c.name]));

  const billing = useAction(async () => {
    const result = await api<RunResult>('/v1/invoices/run', { method: 'POST', body: JSON.stringify({ month }) });
    const count = (status: string) => result.results.filter((r) => r.status === status).length;
    setSummary(
      `${count('issued')} issued, ${count('draft')} drafts, ${count('already_issued')} already issued, ` +
        `${result.adjustmentIds.length} adjustments`,
    );
    // New documents appear at the top: the list starts again from the first page.
    setOlder([]);
    setExhausted(false);
    invoices.reload();
  });

  const loadOlder = useAction(async (before: string) => {
    const rows = await api<Invoice[]>(`/v1/invoices?before=${encodeURIComponent(before)}&limit=${PAGE_SIZE}`);
    setOlder((current) => [...current, ...rows]);
    setExhausted(rows.length < PAGE_SIZE);
  });

  const run = () => {
    setSummary(null);
    if (!MONTH.test(month)) {
      setFormatError(true);
      return;
    }
    setFormatError(false);
    void billing.run();
  };

  return (
    <>
      <h1>Invoices</h1>
      <label>
        Month <input value={month} onChange={(e) => setMonth(e.target.value)} />
      </label>{' '}
      <button onClick={run} disabled={billing.pending}>
        Run billing
      </button>
      {formatError && <p role="alert">Enter a month as YYYY-MM.</p>}
      <ErrorText error={billing.error} />
      {summary && <p role="status">{summary}</p>}
      <ResourceView resource={invoices} isEmpty={(list) => list.length === 0} empty={<p>No invoices yet.</p>}>
        {(firstPage) => {
          const list = [...firstPage, ...older];
          return (
            <>
              <table>
                <thead>
                  <tr>
                    <th>Invoice</th>
                    <th>Customer</th>
                    <th>Period</th>
                    <th>Kind</th>
                    <th>Status</th>
                    <th style={{ textAlign: 'right' }}>Total</th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((i) => (
                    <tr key={i.id}>
                      <td>
                        <Link href={`/invoices/${i.id}`}>#{i.id}</Link>
                      </td>
                      <td>{names.get(i.customer_id) ?? i.customer_id}</td>
                      <td>{i.period_start.slice(0, 7)}</td>
                      <td>
                        {i.kind === 'adjustment' ? `adjustment #${i.seq} of #${i.adjusts_invoice_id}` : 'regular'}
                      </td>
                      <td>{i.status}</td>
                      <td style={{ textAlign: 'right' }}>{formatCents(i.total_cents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <ErrorText error={loadOlder.error} />
              {!exhausted && firstPage.length >= PAGE_SIZE && (
                <button
                  disabled={loadOlder.pending}
                  onClick={() => void loadOlder.run(String(list[list.length - 1].id))}
                >
                  Older
                </button>
              )}
            </>
          );
        }}
      </ResourceView>
    </>
  );
}
