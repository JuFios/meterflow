'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { api } from '../../api';
import { useAction } from '../../lib/action';
import { formatCents, formatDay, formatUtc } from '../../lib/format';
import { ErrorText, ResourceView } from '../../lib/states';
import { useResource } from '../../lib/use-resource';

interface Line {
  kind: string;
  description: string;
  meter: string | null;
  plan_id: string;
  segment_start: string | null;
  segment_end: string | null;
  quantity: string;
  amount_cents: string;
}

interface Detail {
  id: string;
  customer_id: string;
  period_start: string;
  total_cents: string;
  status: string;
  issued_at: string | null;
  voided_at: string | null;
  kind: 'regular' | 'adjustment';
  adjusts_invoice_id: string | null;
  seq: number | null;
  lines: Line[];
  adjustments?: { id: string; seq: number; status: string; total_cents: string; issued_at: string | null }[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The segment end is exclusive, so the last included day is the one before it. */
function linePeriod(l: Line): string {
  if (!l.segment_start || !l.segment_end) return '';
  const last = new Date(new Date(l.segment_end).getTime() - DAY_MS).toISOString();
  return `${formatDay(l.segment_start)} – ${formatDay(last)}`;
}

export default function InvoicePage() {
  const { id } = useParams<{ id: string }>();
  const invoice = useResource<Detail>(`/v1/invoices/${encodeURIComponent(id)}`);
  const voiding = useAction(async (invoiceId: string) => {
    await api(`/v1/invoices/${encodeURIComponent(invoiceId)}/void`, { method: 'POST' });
    invoice.reload();
  });

  return (
    <ResourceView resource={invoice}>
      {(data) => (
        <>
          {data.kind === 'adjustment' ? (
            <h1>
              Adjustment #{data.seq} of invoice{' '}
              <Link href={`/invoices/${data.adjusts_invoice_id}`}>#{data.adjusts_invoice_id}</Link>
            </h1>
          ) : (
            <h1>Invoice #{data.id}</h1>
          )}
          <p>
            Status: <span>{data.status}</span>
          </p>
          <p>Period: {data.period_start.slice(0, 7)}</p>
          <p>
            Customer: <Link href={`/customers/${encodeURIComponent(data.customer_id)}`}>{data.customer_id}</Link>
          </p>
          {data.issued_at && (
            <p>
              Issued: <span>{formatUtc(data.issued_at)}</span>
            </p>
          )}
          {data.voided_at && (
            <p>
              Voided: <span>{formatUtc(data.voided_at)}</span>
            </p>
          )}
          {data.status === 'issued' && data.kind === 'regular' && (
            <button
              disabled={voiding.pending}
              onClick={() => {
                if (window.confirm(`Void invoice #${data.id} and its adjustments?`)) void voiding.run(data.id);
              }}
            >
              Void
            </button>
          )}
          <ErrorText error={voiding.error} />
          <table>
            <thead>
              <tr>
                <th>Description</th>
                <th>Period</th>
                <th>Quantity</th>
                <th style={{ textAlign: 'right' }}>Amount</th>
              </tr>
            </thead>
            <tbody>
              {data.lines.map((l, i) => (
                <tr key={i}>
                  <td>{l.description}</td>
                  <td>{linePeriod(l)}</td>
                  <td>{l.quantity}</td>
                  <td style={{ textAlign: 'right' }}>{formatCents(l.amount_cents)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th colSpan={3} style={{ textAlign: 'left' }}>
                  Total
                </th>
                <td style={{ textAlign: 'right' }}>
                  <strong>{formatCents(data.total_cents)}</strong>
                </td>
              </tr>
            </tfoot>
          </table>
          {data.kind === 'regular' && (
            <>
              <h2>Adjustments</h2>
              {(data.adjustments ?? []).length === 0 ? (
                <p>No adjustments.</p>
              ) : (
                <table>
                  <thead>
                    <tr>
                      <th>Adjustment</th>
                      <th>Status</th>
                      <th style={{ textAlign: 'right' }}>Total</th>
                      <th>Issued</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(data.adjustments ?? []).map((a) => (
                      <tr key={a.id}>
                        <td>
                          <Link href={`/invoices/${a.id}`}>#{a.id}</Link> (seq {a.seq})
                        </td>
                        <td>{a.status}</td>
                        <td style={{ textAlign: 'right' }}>{formatCents(a.total_cents)}</td>
                        <td>{a.issued_at ? formatUtc(a.issued_at) : ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          )}
        </>
      )}
    </ResourceView>
  );
}
