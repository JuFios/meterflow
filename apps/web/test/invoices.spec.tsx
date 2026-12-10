import { act, fireEvent, render, screen } from '@testing-library/react';
import InvoicesPage from '../app/invoices/page';
import { mockApi } from './support/fetch';

beforeEach(() => sessionStorage.setItem('mf_key', 'k'));
afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

const invoice = (over: Record<string, unknown>) => ({
  id: '12',
  customer_id: 'c1',
  period_start: '2026-11-01T00:00:00.000Z',
  period_end: '2026-12-01T00:00:00.000Z',
  total_cents: '4901',
  status: 'issued',
  issued_at: '2026-12-01T00:00:00.000Z',
  voided_at: null,
  kind: 'regular',
  adjusts_invoice_id: null,
  seq: null,
  ...over,
});

const list = [
  invoice({}),
  invoice({ id: '13', customer_id: 'c-unknown', kind: 'adjustment', adjusts_invoice_id: '7', seq: 2 }),
];
const customers = { body: [{ id: 'c1', name: 'Acme' }] };

describe('invoices page', () => {
  it('shows customer names, kinds, periods and totals', async () => {
    mockApi({ 'GET /v1/invoices': { body: list }, 'GET /v1/customers': customers });
    render(<InvoicesPage />);
    expect(await screen.findByText('Acme')).toBeTruthy();
    expect(screen.getByText('c-unknown')).toBeTruthy();
    expect(screen.getByText('adjustment #2 of #7')).toBeTruthy();
    expect(screen.getByText('regular')).toBeTruthy();
    expect(screen.getAllByText('2026-11').length).toBe(2);
    expect(screen.getAllByText('$49.01').length).toBe(2);
    expect(screen.getByRole('link', { name: '#12' }).getAttribute('href')).toBe('/invoices/12');
  });

  it('shows the empty state', async () => {
    mockApi({ 'GET /v1/invoices': { body: [] }, 'GET /v1/customers': customers });
    render(<InvoicesPage />);
    expect(await screen.findByText('No invoices yet.')).toBeTruthy();
  });

  it('rejects a malformed month without a request', async () => {
    const calls = mockApi({ 'GET /v1/invoices': { body: [] }, 'GET /v1/customers': customers });
    render(<InvoicesPage />);
    await screen.findByText('No invoices yet.');
    fireEvent.change(screen.getByLabelText('Month'), { target: { value: '2026-13' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run billing' }));
    expect(await screen.findByText('Enter a month as YYYY-MM.')).toBeTruthy();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('defaults the month to the previous UTC month', async () => {
    mockApi({ 'GET /v1/invoices': { body: [] }, 'GET /v1/customers': customers });
    render(<InvoicesPage />);
    const now = new Date();
    const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const expected = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;
    expect((screen.getByLabelText('Month') as HTMLInputElement).value).toBe(expected);
    await screen.findByText('No invoices yet.');
  });

  it('shows the API message of a failed run', async () => {
    mockApi({
      'GET /v1/invoices': { body: [] },
      'GET /v1/customers': customers,
      'POST /v1/invoices/run': { status: 400, body: { message: 'month must be YYYY-MM and not in the future' } },
    });
    render(<InvoicesPage />);
    await screen.findByText('No invoices yet.');
    fireEvent.click(screen.getByRole('button', { name: 'Run billing' }));
    expect((await screen.findByRole('alert')).textContent).toContain('month must be YYYY-MM');
  });

  it('summarises a successful run and reloads the list', async () => {
    const calls = mockApi({
      'GET /v1/invoices': [{ body: [] }, { body: list }],
      'GET /v1/customers': customers,
      'POST /v1/invoices/run': {
        status: 201,
        body: {
          month: '2026-11',
          invoiceIds: ['12'],
          adjustmentIds: ['13'],
          results: [
            { customerId: 'c1', invoiceId: '12', status: 'issued' },
            { customerId: 'c2', invoiceId: '14', status: 'already_issued' },
          ],
        },
      },
    });
    render(<InvoicesPage />);
    await screen.findByText('No invoices yet.');
    fireEvent.click(screen.getByRole('button', { name: 'Run billing' }));
    expect(await screen.findByText('1 issued, 0 drafts, 1 already issued, 1 adjustments')).toBeTruthy();
    expect(await screen.findByText('Acme')).toBeTruthy();
    expect(calls.filter((c) => c.path === '/v1/invoices')).toHaveLength(2);
  });

  it('sends one POST for a double click', async () => {
    const calls = mockApi({
      'GET /v1/invoices': { body: [] },
      'GET /v1/customers': customers,
      'POST /v1/invoices/run': { body: { month: '2026-11', invoiceIds: [], adjustmentIds: [], results: [] } },
    });
    render(<InvoicesPage />);
    await screen.findByText('No invoices yet.');
    const button = screen.getByRole('button', { name: 'Run billing' });
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });
});
