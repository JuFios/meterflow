import type { ReactNode } from 'react';
import Link from 'next/link';

export const metadata = { title: 'MeterFlow' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: 'system-ui, sans-serif', margin: 0, background: '#f6f7f9' }}>
        <nav style={{ padding: 12, background: '#fff', display: 'flex', gap: 16 }}>
          <Link href="/">Customers</Link>
          <Link href="/invoices">Invoices</Link>
          <Link href="/webhooks">Webhooks</Link>
        </nav>
        <main style={{ maxWidth: 820, margin: '0 auto', padding: 16 }}>{children}</main>
      </body>
    </html>
  );
}
