'use client';

import { useState } from 'react';
import { api, getApiKey, setApiKey } from '../api';
import { useAction } from '../lib/action';
import { formatUtc } from '../lib/format';
import { SecretOnce } from '../lib/secret-once';
import { ErrorText, ResourceView } from '../lib/states';
import { useResource } from '../lib/use-resource';

interface ApiKeyView {
  id: string;
  prefix: string;
  name: string;
  legacy: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

interface CreatedKey extends ApiKeyView {
  key: string;
}

/** True for the key this tab sends: a full key starts with its prefix and `_`; a legacy key equals it. */
function isTabKey(prefix: string, current: string): boolean {
  return current !== '' && (current === prefix || current.startsWith(`${prefix}_`));
}

export default function ApiKeysPage() {
  const keys = useResource<ApiKeyView[]>('/v1/api-keys');
  const [name, setName] = useState('');
  const [created, setCreated] = useState<CreatedKey | null>(null);

  const create = useAction(async () => {
    const trimmed = name.trim();
    const result = await api<CreatedKey>('/v1/api-keys', {
      method: 'POST',
      body: JSON.stringify(trimmed ? { name: trimmed } : {}),
    });
    setName('');
    setCreated(result);
    keys.reload();
  });

  const revoke = useAction(async (key: ApiKeyView) => {
    await api<ApiKeyView>(`/v1/api-keys/${encodeURIComponent(key.id)}/revoke`, { method: 'POST' });
    keys.reload();
  });

  const current = typeof window === 'undefined' ? '' : getApiKey();

  const confirmRevoke = (key: ApiKeyView) => {
    const own = isTabKey(key.prefix, current);
    const message =
      `Revoke key ${key.prefix}? Requests with it are refused at once.` +
      (own ? ' This tab uses it and will need another key.' : '');
    if (window.confirm(message)) void revoke.run(key);
  };

  return (
    <>
      <h1>API keys</h1>
      <ResourceView resource={keys} isEmpty={(list) => list.length === 0} empty={<p>No API keys.</p>}>
        {(list) => (
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Key</th>
                <th>Created</th>
                <th>Last used</th>
                <th>State</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {list.map((k) => (
                <tr key={k.id}>
                  <td>{k.name ? k.name : <em>(no name)</em>}</td>
                  <td>
                    <code>{k.prefix}</code>
                    {isTabKey(k.prefix, current) && <> (this tab)</>}
                  </td>
                  <td>{formatUtc(k.createdAt)}</td>
                  <td>{k.lastUsedAt ? formatUtc(k.lastUsedAt) : 'never'}</td>
                  <td>{k.revokedAt ? `revoked ${formatUtc(k.revokedAt)}` : 'active'}</td>
                  <td>
                    {!k.revokedAt && (
                      <button disabled={revoke.pending} onClick={() => confirmRevoke(k)}>
                        Revoke
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </ResourceView>
      <ErrorText error={revoke.error} />
      {created && (
        <SecretOnce label={`New API key ${created.prefix}`} secret={created.key} onDismiss={() => setCreated(null)}>
          <button
            onClick={() => {
              setApiKey(created.key);
              setCreated(null);
            }}
          >
            Use this key in this tab
          </button>
        </SecretOnce>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void create.run();
        }}
      >
        <label>
          Name <input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
        </label>{' '}
        <button type="submit" disabled={create.pending}>
          Create key
        </button>
        <ErrorText error={create.error} />
      </form>
    </>
  );
}
