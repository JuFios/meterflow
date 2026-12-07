'use client';

import { useEffect, useState } from 'react';
import { api } from '../api';

interface Endpoint {
  id: string;
  url: string;
  secret: string;
}

export default function WebhooksPage() {
  const [endpoints, setEndpoints] = useState<Endpoint[]>([]);
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');

  const load = () => api<Endpoint[]>('/v1/webhooks').then(setEndpoints);
  useEffect(() => {
    void load();
  }, []);

  return (
    <>
      <h1>Webhooks</h1>
      <ul>
        {endpoints.map((e) => (
          <li key={e.id}>
            {e.url} — secret: {e.secret}
          </li>
        ))}
      </ul>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          await api('/v1/webhooks', { method: 'POST', body: JSON.stringify({ url, secret }) });
          setUrl('');
          setSecret('');
          void load();
        }}
      >
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
        <input value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="secret" />
        <button type="submit">Add endpoint</button>
      </form>
    </>
  );
}
