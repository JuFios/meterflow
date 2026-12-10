'use client';

import { useCallback, useRef, useState } from 'react';
import { ApiError } from '../api';

/**
 * Wraps a user action (a button click). While a run is pending further runs return `false` without calling `fn`,
 * so a double click sends one request. A ref guards the same-tick case that state alone would miss.
 */
export function useAction<A extends unknown[]>(
  fn: (...args: A) => Promise<unknown>,
): { run: (...args: A) => Promise<boolean>; pending: boolean; error: ApiError | null } {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const busy = useRef(false);
  const latest = useRef(fn);
  latest.current = fn;

  const run = useCallback(async (...args: A): Promise<boolean> => {
    if (busy.current) return false;
    busy.current = true;
    setPending(true);
    setError(null);
    try {
      await latest.current(...args);
      return true;
    } catch (e) {
      setError(e instanceof ApiError ? e : new ApiError(0, e instanceof Error ? e.message : String(e)));
      return false;
    } finally {
      busy.current = false;
      setPending(false);
    }
  }, []);

  return { run, pending, error };
}
