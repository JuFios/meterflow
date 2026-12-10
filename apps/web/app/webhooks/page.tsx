'use client';

import { useState } from 'react';
import { api, ApiError } from '../api';
import { ErrorText, ResourceView } from '../lib/states';
import { useResource } from '../lib/use-resource';

interface Endpoint {
  id: string;
  url: string;
}

interface CreatedEndpoint extends Endpoint {
  secret: string;
}

export default function WebhooksPage() {
  const endpoints = useResource<Endpoint[]>('/v1/webhooks');
  const [url, setUrl] = useState('');
  const [created, setCreated] = useState<CreatedEndpoint | null>(null);
  const [createError, setCreateError] = useState<ApiError | null>(null);

  return (
    <>
      <h1>Webhooks</h1>
      <ResourceView resource={endpoints} isEmpty={(list) => list.length === 0} empty={<p>No webhook endpoints yet.</p>}>
        {(list) => (
          <ul>
            {list.map((e) => (
              <li key={e.id} style={{ overflowWrap: 'anywhere' }}>
                {e.url}
              </li>
            ))}
          </ul>
        )}
      </ResourceView>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            const endpoint = await api<CreatedEndpoint>('/v1/webhooks', {
              method: 'POST',
              body: JSON.stringify({ url }),
            });
            setCreateError(null);
            setUrl('');
            if (endpoint.secret) setCreated(endpoint);
            endpoints.reload();
          } catch (err) {
            setCreateError(err instanceof ApiError ? err : new ApiError(0, 'The API cannot be reached.'));
          }
        }}
      >
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
        <button type="submit">Add endpoint</button>
        <ErrorText error={createError} />
      </form>
      {created && (
        <p>
          Signing secret for {created.url} — copy it now, it will not be shown again: <code>{created.secret}</code>
        </p>
      )}
    </>
  );
}
