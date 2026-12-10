'use client';

import { useParams } from 'next/navigation';
import { formatCents } from '../../lib/format';
import { ResourceView } from '../../lib/states';
import { useResource } from '../../lib/use-resource';

interface Detail {
  id: string;
  total_cents: string;
  lines: { description: string; quantity: string; amount_cents: string }[];
}

export default function InvoicePage() {
  const { id } = useParams<{ id: string }>();
  const invoice = useResource<Detail>(`/v1/invoices/${encodeURIComponent(id)}`);

  return (
    <ResourceView resource={invoice}>
      {(data) => (
        <>
          <h1>Invoice #{data.id}</h1>
          <table>
            <tbody>
              {data.lines.map((l, i) => (
                <tr key={i}>
                  <td>{l.description}</td>
                  <td>{l.quantity}</td>
                  <td>{formatCents(l.amount_cents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <strong>Total: {formatCents(data.total_cents)}</strong>
        </>
      )}
    </ResourceView>
  );
}
