'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';

export type Resource<T> = {
  state: 'loading' | 'error' | 'ready';
  data?: T;
  error?: ApiError;
  reload: () => void;
};

interface Loaded<T> {
  /** The path and key generation the answer belongs to. */
  path: string | null;
  keyGen: number;
  state: Resource<T>['state'];
  data?: T;
  error?: ApiError;
}

/** Loads `path` through `api`; `null` loads nothing. Reloads on `reload()`, a new path and a key change. */
export function useResource<T>(path: string | null): Resource<T> {
  const [keyGen, setKeyGen] = useState(0);
  const [result, setResult] = useState<Loaded<T>>({ path, keyGen: 0, state: 'loading' });
  const [version, setVersion] = useState(0);
  const counter = useRef(0);

  const reload = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    // Another key may be another tenant: its data must not appear under the previous tenant's.
    const onKey = () => setKeyGen((g) => g + 1);
    window.addEventListener('mf-key', onKey);
    return () => window.removeEventListener('mf-key', onKey);
  }, []);

  useEffect(() => {
    const request = ++counter.current;
    // A retry after an error shows that it is loading; a plain reload keeps the current data on screen until the
    // new answer arrives.
    setResult((current) =>
      current.path === path && current.keyGen === keyGen && current.state === 'ready'
        ? current
        : { path, keyGen, state: 'loading' },
    );
    if (path === null) return;
    api<T>(path).then(
      (data) => {
        if (request === counter.current) setResult({ path, keyGen, state: 'ready', data });
      },
      (e: unknown) => {
        if (request !== counter.current) return;
        const error = e instanceof ApiError ? e : new ApiError(0, e instanceof Error ? e.message : String(e));
        setResult({ path, keyGen, state: 'error', error });
      },
    );
    return () => {
      // Invalidate this request when the effect is superseded or the component unmounts.
      counter.current = request + 1;
    };
  }, [path, keyGen, version]);

  // Checked while rendering, not in an effect: data of another path or key is never on screen, not even once.
  if (result.path !== path || result.keyGen !== keyGen) return { state: 'loading', reload };
  return { state: result.state, data: result.data, error: result.error, reload };
}
