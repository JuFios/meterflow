'use client';

import type { ReactNode } from 'react';

/**
 * Shows a signing secret that the API will never return again. It is rendered from component state only: it is
 * never written to storage, the URL or the console.
 */
export function SecretOnce(props: { label: string; secret: string; onDismiss: () => void; children?: ReactNode }) {
  const { label, secret, onDismiss, children } = props;
  return (
    <div role="region" aria-label={label} style={{ border: '1px solid #c90', padding: 12, margin: '12px 0' }}>
      <p>Copy this secret now. It will not be shown again.</p>
      <p style={{ overflowWrap: 'anywhere' }}>
        <code>{secret}</code>
      </p>
      {children}
      <button onClick={onDismiss}>I have stored it</button>
    </div>
  );
}
