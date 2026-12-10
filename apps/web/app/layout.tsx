import type { ReactNode } from 'react';
import Link from 'next/link';
import { KeyBar } from './lib/key-bar';
import { KeyScope } from './lib/key-scope';

export const metadata = { title: 'MeterFlow' };
// Every page is rendered per request, so each response carries a new script nonce (see middleware.ts).
export const dynamic = 'force-dynamic';

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: 'system-ui, sans-serif', margin: 0, background: '#f6f7f9' }}>
        <nav style={{ padding: 12, background: '#fff', display: 'flex', gap: 16 }}>
          <Link href="/">Customers</Link>
          <Link href="/invoices">Invoices</Link>
          <Link href="/webhooks">Webhooks</Link>
          <Link href="/webhooks/deliveries">Deliveries</Link>
          <Link href="/api-keys">API keys</Link>
          <KeyBar />
        </nav>
        <main style={{ maxWidth: 820, margin: '0 auto', padding: 16 }}>
          <KeyScope>{children}</KeyScope>
        </main>
      </body>
    </html>
  );
}
