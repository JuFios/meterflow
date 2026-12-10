'use client';

import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { getApiKey } from '../api';

/**
 * Starts the page again whenever the tab's API key changes. Another key may be another tenant: older pages, a
 * secret just shown, filters and answers still on their way all belong to the previous one, so the whole page state
 * is dropped instead of each screen having to remember to. The same key entered again keeps the page, so a secret
 * shown once is not lost by pressing Enter in the key bar.
 */
export function KeyScope({ children }: { children: ReactNode }) {
  const [generation, setGeneration] = useState(0);
  const current = useRef<string | null>(null);
  useEffect(() => {
    current.current = getApiKey();
    const onKey = () => {
      const key = getApiKey();
      if (key === current.current) return;
      current.current = key;
      setGeneration((g) => g + 1);
    };
    window.addEventListener('mf-key', onKey);
    return () => window.removeEventListener('mf-key', onKey);
  }, []);
  return <Fragment key={generation}>{children}</Fragment>;
}
