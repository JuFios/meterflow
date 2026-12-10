'use client';

import Link from 'next/link';
import { useState } from 'react';
import { api } from './api';
import { useAction } from './lib/action';
import { ErrorText, ResourceView } from './lib/states';
import { useResource } from './lib/use-resource';

interface Customer {
  id: string;
  name: string;
}

export default function CustomersPage() {
  const customers = useResource<Customer[]>('/v1/customers');
  const [name, setName] = useState('');
  const add = useAction(async () => {
    await api('/v1/customers', { method: 'POST', body: JSON.stringify({ name }) });
    setName('');
    customers.reload();
  });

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
        onSubmit={(e) => {
          e.preventDefault();
          void add.run();
        }}
      >
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New customer" />
        <button type="submit" disabled={add.pending}>
          Add
        </button>
        <ErrorText error={add.error} />
      </form>
    </>
  );
}
