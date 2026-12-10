'use client';

import { useEffect, useState } from 'react';
import { getApiKey, setApiKey } from '../api';

export function KeyBar() {
  const [key, setKey] = useState('');

  useEffect(() => {
    // Also follows a key set elsewhere in the tab, e.g. a new key put to use on the API keys page.
    const show = () => setKey(getApiKey());
    show();
    window.addEventListener('mf-key', show);
    return () => window.removeEventListener('mf-key', show);
  }, []);

  return (
    <form
      style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}
      onSubmit={(e) => {
        e.preventDefault();
        setApiKey(key);
      }}
    >
      <input type="password" aria-label="API key" value={key} onChange={(e) => setKey(e.target.value)} />
      <button type="submit">Use key</button>
    </form>
  );
}
