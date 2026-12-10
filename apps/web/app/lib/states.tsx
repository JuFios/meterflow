'use client';

import type { ReactNode } from 'react';
import type { ApiError } from '../api';
import type { Resource } from './use-resource';

export function ResourceView<T>(props: {
  resource: Resource<T>;
  isEmpty?: (data: T) => boolean;
  empty?: ReactNode;
  children: (data: T) => ReactNode;
}) {
  const { resource, isEmpty, empty, children } = props;
  if (resource.state === 'loading') return <p role="status">Loading…</p>;
  if (resource.state === 'error') {
    return (
      <div role="alert">
        <p>{resource.error?.message}</p>
        <button onClick={resource.reload}>Retry</button>
      </div>
    );
  }
  const data = resource.data as T;
  if (isEmpty?.(data)) return <>{empty}</>;
  return <>{children(data)}</>;
}

/** Shows the error of a user action (a form submit). */
export function ErrorText({ error }: { error?: ApiError | null }) {
  return error ? <p role="alert">{error.message}</p> : null;
}
