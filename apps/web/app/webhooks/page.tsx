'use client';

import { useState } from 'react';
import Link from 'next/link';
import { api } from '../api';
import { useAction } from '../lib/action';
import { formatUtc } from '../lib/format';
import { SecretOnce } from '../lib/secret-once';
import { ErrorText, ResourceView } from '../lib/states';
import { useResource } from '../lib/use-resource';

const ENDPOINT_LIMIT = 20;
const DISABLE_CONFIRMATION =
  'Disable this endpoint? Its pending deliveries are cancelled and it cannot be enabled again.';

interface Endpoint {
  id: string;
  url: string;
  disabled_at: string | null;
}

interface Revealed {
  label: string;
  secret: string;
  note?: string;
}

export default function WebhooksPage() {
  const endpoints = useResource<Endpoint[]>('/v1/webhooks');
  const [url, setUrl] = useState('');
  const [revealed, setRevealed] = useState<Revealed | null>(null);
  const [disabledNote, setDisabledNote] = useState<string | null>(null);

  const create = useAction(async () => {
    const endpoint = await api<{ id: string; url: string; secret?: string }>('/v1/webhooks', {
      method: 'POST',
      body: JSON.stringify({ url }),
    });
    setUrl('');
    setDisabledNote(null);
    if (endpoint.secret) setRevealed({ label: `Signing secret for ${endpoint.url}`, secret: endpoint.secret });
    endpoints.reload();
  });

  const rotate = useAction(async (endpoint: Endpoint) => {
    const result = await api<{ secret: string; previousSecretExpiresAt: string | null }>(
      `/v1/webhooks/${encodeURIComponent(endpoint.id)}/rotate-secret`,
      { method: 'POST' },
    );
    setDisabledNote(null);
    setRevealed({
      label: `New signing secret for ${endpoint.url}`,
      secret: result.secret,
      note: result.previousSecretExpiresAt
        ? `The previous secret stays valid until ${formatUtc(result.previousSecretExpiresAt)}.`
        : 'There was no previous secret.',
    });
  });

  const disable = useAction(async (endpoint: Endpoint) => {
    const result = await api<{ cancelledDeliveries: number }>(
      `/v1/webhooks/${encodeURIComponent(endpoint.id)}/disable`,
      { method: 'POST' },
    );
    setRevealed(null);
    setDisabledNote(`Disabled; ${result.cancelledDeliveries} pending deliveries cancelled.`);
    endpoints.reload();
  });

  return (
    <>
      <h1>Webhooks</h1>
      <ResourceView resource={endpoints} isEmpty={(list) => list.length === 0} empty={<p>No webhook endpoints yet.</p>}>
        {(list) => (
          <>
            <p>
              {list.filter((e) => !e.disabled_at).length} of {ENDPOINT_LIMIT} enabled endpoints
            </p>
            <table>
              <thead>
                <tr>
                  <th>URL</th>
                  <th>State</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {list.map((e) => (
                  <tr key={e.id}>
                    <td style={{ overflowWrap: 'anywhere' }}>{e.url}</td>
                    <td>{e.disabled_at ? `disabled ${formatUtc(e.disabled_at)}` : 'enabled'}</td>
                    <td>
                      {!e.disabled_at && (
                        <>
                          <button disabled={rotate.pending} onClick={() => void rotate.run(e)}>
                            Rotate secret
                          </button>{' '}
                          <button
                            disabled={disable.pending}
                            onClick={() => {
                              if (window.confirm(DISABLE_CONFIRMATION)) void disable.run(e);
                            }}
                          >
                            Disable
                          </button>{' '}
                        </>
                      )}
                      <Link href={`/webhooks/deliveries?endpointId=${encodeURIComponent(e.id)}`}>Deliveries</Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </ResourceView>
      <ErrorText error={rotate.error} />
      <ErrorText error={disable.error} />
      {disabledNote && <p role="status">{disabledNote}</p>}
      {revealed && (
        <SecretOnce label={revealed.label} secret={revealed.secret} onDismiss={() => setRevealed(null)}>
          {revealed.note && <p>{revealed.note}</p>}
        </SecretOnce>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void create.run();
        }}
      >
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
        <button type="submit" disabled={create.pending}>
          Add endpoint
        </button>
        <ErrorText error={create.error} />
      </form>
    </>
  );
}
