import { act, fireEvent, render, screen } from '@testing-library/react';
import InvoicePage from '../app/invoices/[id]/page';
import { mockApi } from './support/fetch';

let params = { id: '12' };
jest.mock('next/navigation', () => ({ useParams: () => params }));

beforeEach(() => {
  params = { id: '12' };
  sessionStorage.setItem('mf_key', 'k');
});
afterEach(() => {
  jest.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

const line = (over: Record<string, unknown>) => ({
  kind: 'base',
  description: 'Starter plan',
  meter: null,
  plan_id: 'starter',
  segment_start: null,
  segment_end: null,
  quantity: '1',
  amount_cents: '4900',
  ...over,
});

const regular = (over: Record<string, unknown> = {}) => ({
  id: '12',
  customer_id: 'cust-1',
  period_start: '2026-11-01T00:00:00.000Z',
  period_end: '2026-12-01T00:00:00.000Z',
  total_cents: '4906',
  status: 'issued',
  issued_at: '2026-12-01T03:04:00.000Z',
  voided_at: null,
  kind: 'regular',
  adjusts_invoice_id: null,
  seq: null,
  created_at: '2026-12-01T00:00:00.000Z',
  lines: [
    line({}),
    line({ kind: 'proration_credit', description: 'Credit', amount_cents: '-495' }),
    line({
      kind: 'usage',
      description: 'API calls',
      meter: 'api_calls',
      segment_start: '2026-11-01T00:00:00.000Z',
      segment_end: '2026-11-16T00:00:00.000Z',
      quantity: '1500.25',
      amount_cents: '501',
    }),
  ],
  adjustments: [
    { id: '13', seq: 1, status: 'issued', total_cents: '2300', issued_at: '2026-12-05T10:00:00.000Z', voided_at: null },
    { id: '14', seq: 2, status: 'void', total_cents: '100', issued_at: '2026-12-06T10:00:00.000Z', voided_at: null },
  ],
  ...over,
});

const adjustment = {
  ...regular({ id: '13', kind: 'adjustment', adjusts_invoice_id: '12', seq: 1 }),
  adjustments: undefined,
};

describe('invoice card', () => {
  it('shows lines, total and adjustments with links', async () => {
    mockApi({ 'GET /v1/invoices/12': { body: regular() } });
    render(<InvoicePage />);
    expect(await screen.findByText('Invoice #12')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'cust-1' }).getAttribute('href')).toBe('/customers/cust-1');
    expect(screen.getByText('2026-11-01 – 2026-11-15')).toBeTruthy();
    expect(screen.getByText('1500.25')).toBeTruthy();
    expect(screen.getByText('-$4.95')).toBeTruthy();
    expect(screen.getByText('$49.06')).toBeTruthy();
    expect(screen.getByRole('link', { name: '#13' }).getAttribute('href')).toBe('/invoices/13');
    expect(screen.getByRole('link', { name: '#14' }).getAttribute('href')).toBe('/invoices/14');
    expect(screen.getByText('2026-12-01 03:04 UTC')).toBeTruthy();
  });

  it('shows no adjustments for a regular invoice without any', async () => {
    mockApi({ 'GET /v1/invoices/12': { body: regular({ adjustments: [] }) } });
    render(<InvoicePage />);
    expect(await screen.findByText('No adjustments.')).toBeTruthy();
  });

  it('shows an adjustment document linked to its invoice, without an adjustments section', async () => {
    params = { id: '13' };
    mockApi({ 'GET /v1/invoices/13': { body: adjustment } });
    render(<InvoicePage />);
    expect(await screen.findByText(/Adjustment #1 of invoice/)).toBeTruthy();
    expect(screen.getByRole('link', { name: '#12' }).getAttribute('href')).toBe('/invoices/12');
    expect(screen.queryByText('Adjustments')).toBeNull();
    expect(screen.queryByText('No adjustments.')).toBeNull();
  });

  it('offers Void only for an issued regular invoice', async () => {
    for (const [body, expected] of [
      [regular(), true],
      [regular({ status: 'draft' }), false],
      [regular({ status: 'void' }), false],
      [{ ...adjustment }, false],
    ] as const) {
      params = { id: String(body.id) };
      mockApi({ [`GET /v1/invoices/${body.id}`]: { body } });
      const { unmount } = render(<InvoicePage />);
      await screen.findByRole('heading', { level: 1 });
      expect(!!screen.queryByRole('button', { name: 'Void' })).toBe(expected);
      unmount();
    }
  });

  it('sends nothing when the confirmation is declined', async () => {
    const calls = mockApi({ 'GET /v1/invoices/12': { body: regular() } });
    const confirm = jest.spyOn(window, 'confirm').mockReturnValue(false);
    render(<InvoicePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Void' }));
    expect(confirm).toHaveBeenCalledWith('Void invoice #12 and its adjustments?');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('sends one POST for a double click and then shows void', async () => {
    const calls = mockApi({
      'GET /v1/invoices/12': [
        { body: regular() },
        { body: regular({ status: 'void', voided_at: '2026-12-07T00:00:00.000Z', adjustments: [] }) },
      ],
      'POST /v1/invoices/12/void': { body: { id: '12', status: 'void', voidedAdjustmentIds: [] } },
    });
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    render(<InvoicePage />);
    const button = await screen.findByRole('button', { name: 'Void' });
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(await screen.findByText('void')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Void' })).toBeNull();
  });

  it('shows a conflict from the API', async () => {
    mockApi({
      'GET /v1/invoices/12': { body: regular() },
      'POST /v1/invoices/12/void': { status: 409, body: { message: 'only an issued invoice can be voided' } },
    });
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    render(<InvoicePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Void' }));
    expect((await screen.findByRole('alert')).textContent).toContain('only an issued invoice can be voided');
  });

  it('shows a description containing HTML as text', async () => {
    mockApi({
      'GET /v1/invoices/12': { body: regular({ lines: [line({ description: '<b>bold</b>' })] }) },
    });
    const { container } = render(<InvoicePage />);
    expect(await screen.findByText('<b>bold</b>')).toBeTruthy();
    expect(container.querySelector('b')).toBeNull();
  });
});
