import { render, screen } from '@testing-library/react';
import InvoicePage from '../app/invoices/[id]/page';
import InvoicesPage from '../app/invoices/page';
import WebhooksPage from '../app/webhooks/page';
import { mockApi } from './support/fetch';

jest.mock('next/navigation', () => ({ useParams: () => ({ id: '7' }) }));

beforeEach(() => sessionStorage.setItem('mf_key', 'k'));
afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

const busy = { status: 500, body: { message: 'database busy' } };

describe('screen states', () => {
  it('the invoices page shows loading, then the error', async () => {
    mockApi({ 'GET /v1/invoices?limit=50': busy });
    render(<InvoicesPage />);
    expect(screen.getByRole('status')).toBeTruthy();
    expect((await screen.findByRole('alert')).textContent).toContain('database busy');
  });

  it('the invoice card shows loading, then the error', async () => {
    mockApi({ 'GET /v1/invoices/7': busy });
    render(<InvoicePage />);
    expect(screen.getByRole('status')).toBeTruthy();
    expect((await screen.findByRole('alert')).textContent).toContain('database busy');
  });

  it('the webhooks page shows loading, then the error', async () => {
    mockApi({ 'GET /v1/webhooks': busy });
    render(<WebhooksPage />);
    expect(screen.getByRole('status')).toBeTruthy();
    expect((await screen.findByRole('alert')).textContent).toContain('database busy');
  });

  it('the invoice card shows the API message for an unknown id', async () => {
    mockApi({});
    render(<InvoicePage />);
    expect((await screen.findByRole('alert')).textContent).toContain('Not Found');
  });

  it('the invoice card formats amounts beyond 2^53 exactly', async () => {
    mockApi({
      'GET /v1/invoices/7': {
        body: {
          id: '7',
          kind: 'regular',
          period_start: '2026-11-01T00:00:00.000Z',
          status: 'issued',
          total_cents: '9007199254740993',
          lines: [{ description: 'Credit', quantity: '1', amount_cents: '-495' }],
        },
      },
    });
    render(<InvoicePage />);
    expect(await screen.findByText(/\$90,071,992,547,409\.93/)).toBeTruthy();
    expect(screen.getByText('-$4.95')).toBeTruthy();
  });
});
