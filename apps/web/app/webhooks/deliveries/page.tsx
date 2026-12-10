'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { api, ApiError } from '../../api';
import { useAction } from '../../lib/action';
import { formatUtc } from '../../lib/format';
import { ErrorText, ResourceView } from '../../lib/states';
import { useResource } from '../../lib/use-resource';

const PAGE_SIZE = 50;
const STATUSES = ['pending', 'succeeded', 'dead', 'cancelled'];

interface Delivery {
  id: string;
  endpointId: string;
  type: string;
  status: string;
  attempts: number;
  nextAttemptAt: string | null;
  lastError: string | null;
  httpStatus: number | null;
  deliveredAt: string | null;
}

interface Attempt {
  startedAt: string;
  durationMs: number;
  httpStatus: number | null;
  error: string | null;
}

function listPath(status: string, endpointId: string, before?: string): string {
  const query: string[] = [];
  if (status) query.push(`status=${encodeURIComponent(status)}`);
  if (endpointId) query.push(`endpointId=${encodeURIComponent(endpointId)}`);
  if (before) query.push(`before=${encodeURIComponent(before)}`);
  query.push(`limit=${PAGE_SIZE}`);
  return `/v1/webhooks/deliveries?${query.join('&')}`;
}

function Attempts({ id }: { id: string }) {
  const attempts = useResource<Attempt[]>(`/v1/webhooks/deliveries/${encodeURIComponent(id)}/attempts`);
  return (
    <ResourceView resource={attempts} isEmpty={(list) => list.length === 0} empty={<p>No attempts yet.</p>}>
      {(list) => (
        <table>
          <thead>
            <tr>
              <th>Started</th>
              <th>Duration ms</th>
              <th>HTTP status</th>
              <th>Error</th>
            </tr>
          </thead>
          <tbody>
            {list.map((a, i) => (
              <tr key={i}>
                <td>{formatUtc(a.startedAt)}</td>
                <td>{a.durationMs}</td>
                <td>{a.httpStatus ?? ''}</td>
                <td>{a.error ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </ResourceView>
  );
}

/** The search parameters are read on the client only, inside a Suspense boundary as Next requires. */
export default function DeliveriesPage() {
  return (
    <Suspense fallback={<p>Loading…</p>}>
      <FromUrl />
    </Suspense>
  );
}

/** Next keeps the page mounted when only the query changes: a new `endpointId` starts the log again. */
function FromUrl() {
  const endpointId = useSearchParams()?.get('endpointId') ?? '';
  return <DeliveryLog key={endpointId} initialEndpoint={endpointId} />;
}

function DeliveryLog({ initialEndpoint }: { initialEndpoint: string }) {
  const [status, setStatus] = useState('');
  const [endpointId, setEndpointId] = useState(initialEndpoint);
  const [older, setOlder] = useState<Delivery[]>([]);
  const [exhausted, setExhausted] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [retryId, setRetryId] = useState<string | null>(null);

  const endpoints = useResource<{ id: string; url: string }[]>('/v1/webhooks');
  const path = listPath(status, endpointId);
  const first = useResource<Delivery[]>(path);
  // The list the older pages belong to; a page that arrives after the filter changed belongs to no list on screen.
  const listOf = useRef(path);

  // A new filter starts again from the first page.
  useEffect(() => {
    listOf.current = path;
    setOlder([]);
    setExhausted(false);
  }, [path]);

  const loadOlder = useAction(async (before: string) => {
    const requested = path;
    const rows = await api<Delivery[]>(listPath(status, endpointId, before));
    if (listOf.current !== requested) return;
    setOlder((current) => [...current, ...rows]);
    setExhausted(rows.length < PAGE_SIZE);
  });

  const retry = useAction(async (id: string) => {
    const result = await api<{ status: string; nextAttemptAt: string }>(
      `/v1/webhooks/deliveries/${encodeURIComponent(id)}/retry`,
      { method: 'POST' },
    );
    // The row shows its new state where it is: an older page keeps its place, the first page is read again.
    const retried = (d: Delivery): Delivery =>
      d.id !== id
        ? d
        : {
            ...d,
            status: result.status,
            attempts: 0,
            nextAttemptAt: result.nextAttemptAt,
            lastError: null,
            httpStatus: null,
          };
    setOlder((current) => current.map(retried));
    first.reload();
  });
  const retryRun = (id: string) => {
    setRetryId(id);
    void retry.run(id);
  };

  return (
    <>
      <h1>Webhook deliveries</h1>
      <p>
        <select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">all</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>{' '}
        <select aria-label="Endpoint" value={endpointId} onChange={(e) => setEndpointId(e.target.value)}>
          <option value="">all</option>
          {(endpoints.data ?? []).map((e) => (
            <option key={e.id} value={e.id}>
              {e.url}
            </option>
          ))}
        </select>
      </p>
      <ResourceView
        resource={first}
        isEmpty={(list) => list.length === 0 && older.length === 0}
        empty={<p>No deliveries.</p>}
      >
        {(firstPage) => {
          // A retry under a status filter moves the next row up into the first page; it is shown once.
          const onFirst = new Set(firstPage.map((d) => d.id));
          const rows = [...firstPage, ...older.filter((d) => !onFirst.has(d.id))];
          const canLoadOlder = !exhausted && firstPage.length >= PAGE_SIZE && rows.length > 0;
          return (
            <>
              <table>
                <thead>
                  <tr>
                    <th>Id</th>
                    <th>Endpoint</th>
                    <th>Type</th>
                    <th>Status</th>
                    <th>Attempts</th>
                    <th>When</th>
                    <th>Last error</th>
                    <th>HTTP status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((d) => (
                    <DeliveryRow
                      key={d.id}
                      delivery={d}
                      expanded={open === d.id}
                      onToggle={() => setOpen(open === d.id ? null : d.id)}
                      onRetry={() => retryRun(d.id)}
                      retryPending={retry.pending}
                      retryError={retryId === d.id ? retry.error : null}
                    />
                  ))}
                </tbody>
              </table>
              <ErrorText error={loadOlder.error} />
              {canLoadOlder && (
                <button
                  disabled={loadOlder.pending}
                  onClick={() => void loadOlder.run(rows[rows.length - 1].id)}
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

function DeliveryRow(props: {
  delivery: Delivery;
  expanded: boolean;
  onToggle: () => void;
  onRetry: () => void;
  retryPending: boolean;
  retryError: ApiError | null;
}) {
  const { delivery: d, expanded, onToggle, onRetry, retryPending, retryError } = props;
  return (
    <>
      <tr>
        <td>{d.id}</td>
        <td>{d.endpointId}</td>
        <td>{d.type}</td>
        <td>{d.status}</td>
        <td>{d.attempts}</td>
        <td>
          {d.status === 'pending' && d.nextAttemptAt && <>Next attempt {formatUtc(d.nextAttemptAt)}</>}
          {d.deliveredAt && <>Delivered {formatUtc(d.deliveredAt)}</>}
        </td>
        <td>{d.lastError ?? ''}</td>
        <td>{d.httpStatus ?? ''}</td>
        <td>
          <button onClick={onToggle}>Attempts</button>
          {d.status === 'dead' && (
            <>
              {' '}
              <button disabled={retryPending} onClick={onRetry}>
                Retry
              </button>
              <ErrorText error={retryError} />
            </>
          )}
        </td>
      </tr>
      {expanded && (
        <tr>
          <td colSpan={9}>
            <Attempts id={d.id} />
          </td>
        </tr>
      )}
    </>
  );
}
