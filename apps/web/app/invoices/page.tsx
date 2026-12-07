'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api, money } from '../api';

interface Invoice {
  id: string;
  customer_id: string;
  period_start: string;
  total_cents: string;
  status: string;
}

export default function InvoicesPage() {
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [month, setMonth] = useState('2026-11');

  const load = () => api<Invoice[]>('/v1/invoices').then(setInvoices);
  useEffect(() => {
    void load();
  }, []);

  return (
    <>
      <h1>Invoices</h1>
      <input value={month} onChange={(e) => setMonth(e.target.value)} />
      <button
        onClick={async () => {
          await api('/v1/invoices/run', { method: 'POST', body: JSON.stringify({ month }) });
          void load();
        }}
      >
        Run billing
      </button>
      <ul>
        {invoices.map((i) => (
          <li key={i.id}>
            <Link href={`/invoices/${i.id}`}>#{i.id}</Link> — {i.period_start.slice(0, 10)} — {money(i.total_cents)} — {i.status}
          </li>
        ))}
      </ul>
    </>
  );
}
