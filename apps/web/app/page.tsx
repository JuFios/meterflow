'use client';

import { useEffect, useState } from 'react';
import { api } from './api';

interface Customer {
  id: string;
  name: string;
}

export default function CustomersPage() {
  const [key, setKey] = useState('');
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [name, setName] = useState('');

  const load = () => api<Customer[]>('/v1/customers').then(setCustomers);

  useEffect(() => {
    setKey(localStorage.getItem('mf_key') ?? '');
    void load();
  }, []);

  return (
    <>
      <h1>Customers</h1>
      <input
        value={key}
        placeholder="API key"
        onChange={(e) => {
          setKey(e.target.value);
          localStorage.setItem('mf_key', e.target.value);
        }}
      />
      <button onClick={() => void load()}>Reload</button>
      <ul>
        {customers.map((c) => (
          <li key={c.id} dangerouslySetInnerHTML={{ __html: c.name }} />
        ))}
      </ul>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          await api('/v1/customers', { method: 'POST', body: JSON.stringify({ name }) });
          setName('');
          void load();
        }}
      >
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New customer" />
        <button type="submit">Add</button>
      </form>
    </>
  );
}
