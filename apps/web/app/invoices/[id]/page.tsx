'use client';

import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { api, money } from '../../api';

interface Detail {
  id: string;
  total_cents: string;
  lines: { description: string; quantity: number; amount_cents: string }[];
}

export default function InvoicePage() {
  const { id } = useParams<{ id: string }>();
  const [invoice, setInvoice] = useState<Detail | null>(null);

  useEffect(() => {
    void api<Detail>(`/v1/invoices/${id}`).then(setInvoice);
  }, [id]);

  if (!invoice) return <p>Loading…</p>;
  return (
    <>
      <h1>Invoice #{invoice.id}</h1>
      <table>
        <tbody>
          {invoice.lines.map((l, i) => (
            <tr key={i}>
              <td>{l.description}</td>
              <td>{l.quantity}</td>
              <td>{money(l.amount_cents)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <strong>Total: {money(invoice.total_cents)}</strong>
    </>
  );
}
