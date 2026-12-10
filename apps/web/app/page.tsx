'use client';

import Link from 'next/link';
import { useState } from 'react';
import { api, ApiError } from './api';
import { ErrorText, ResourceView } from './lib/states';
import { useResource } from './lib/use-resource';

interface Customer {
  id: string;
  name: string;
}

export default function CustomersPage() {
  const customers = useResource<Customer[]>('/v1/customers');
  const [name, setName] = useState('');
  const [addError, setAddError] = useState<ApiError | null>(null);

  return (
    <>
      <h1>Customers</h1>
      <ResourceView resource={customers} isEmpty={(list) => list.length === 0} empty={<p>No customers yet.</p>}>
        {(list) => (
          <ul>
            {list.map((c) => (
              <li key={c.id} style={{ overflowWrap: 'anywhere' }}>
                <Link href={`/customers/${encodeURIComponent(c.id)}`}>{c.name}</Link>
              </li>
            ))}
          </ul>
        )}
      </ResourceView>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await api('/v1/customers', { method: 'POST', body: JSON.stringify({ name }) });
            setAddError(null);
            setName('');
            customers.reload();
          } catch (err) {
            setAddError(err instanceof ApiError ? err : new ApiError(0, 'The API cannot be reached.'));
          }
        }}
      >
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New customer" />
        <button type="submit">Add</button>
        <ErrorText error={addError} />
      </form>
    </>
  );
}
