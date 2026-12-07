'use client';

import { useEffect, useState } from 'react';
import { api } from '../api';

interface Endpoint {
  id: string;
  url: string;
}

interface CreatedEndpoint extends Endpoint {
  secret: string;
}

export default function WebhooksPage() {
  const [endpoints, setEndpoints] = useState<Endpoint[]>([]);
  const [url, setUrl] = useState('');
  const [created, setCreated] = useState<CreatedEndpoint | null>(null);

  const load = () => api<Endpoint[]>('/v1/webhooks').then(setEndpoints);
  useEffect(() => {
    void load();
  }, []);

  return (
    <>
      <h1>Webhooks</h1>
      <ul>
        {endpoints.map((e) => (
          <li key={e.id}>{e.url}</li>
        ))}
      </ul>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const endpoint = await api<CreatedEndpoint>('/v1/webhooks', { method: 'POST', body: JSON.stringify({ url }) });
          setUrl('');
          if (endpoint.secret) setCreated(endpoint);
          void load();
        }}
      >
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
        <button type="submit">Add endpoint</button>
      </form>
      {created && (
        <p>
          Signing secret for {created.url} — copy it now, it will not be shown again: <code>{created.secret}</code>
        </p>
      )}
    </>
  );
}
