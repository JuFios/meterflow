import { fireEvent, render, screen, within } from '@testing-library/react';
import CustomerPage from '../app/customers/[id]/page';
import { mockApi } from './support/fetch';

jest.mock('next/navigation', () => ({ useParams: () => ({ id: 'c-1' }) }));

const NOV_TOTALS = 'GET /v1/customers/c-1/usage?from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z';
const OCT_TOTALS = 'GET /v1/customers/c-1/usage?from=2026-10-01T00:00:00Z&to=2026-11-01T00:00:00Z';
const NOV_DAILY = 'GET /v1/customers/c-1/usage/daily?from=2026-11-01&to=2026-12-01';
const OCT_DAILY = 'GET /v1/customers/c-1/usage/daily?from=2026-10-01&to=2026-11-01';

function routes(extra: Record<string, never | object> = {}) {
  return {
    'GET /v1/customers/c-1': { body: { id: 'c-1', name: 'Acme' } },
    'GET /v1/customers/c-1/subscriptions': {
      body: [{ id: '1', planId: 'starter', startedAt: '2026-01-01T00:00:00.000Z', endedAt: null }],
    },
    [NOV_TOTALS]: { body: { api_calls: '1500.25', storage_gb: '3' } },
    [NOV_DAILY]: {
      body: {
        days: [
          { day: '2026-11-03', meter: 'api_calls', quantity: '1234.5' },
          { day: '2026-11-04', meter: 'storage_gb', quantity: '9' },
        ],
      },
    },
    [OCT_TOTALS]: { body: {} },
    [OCT_DAILY]: { body: { days: [] } },
    ...extra,
  };
}

beforeEach(() => {
  sessionStorage.setItem('mf_key', 'k');
  jest.useFakeTimers({
    now: new Date('2026-11-15T12:00:00Z'),
    doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'],
  });
});
afterEach(() => {
  jest.useRealTimers();
  sessionStorage.clear();
});

describe('customer page', () => {
  it('shows loading, then the name, subscriptions, totals and the chart', async () => {
    mockApi(routes());
    const { container } = render(<CustomerPage />);
    expect(screen.getAllByRole('status').length).toBeGreaterThan(0);
    expect(await screen.findByRole('heading', { name: 'Acme' })).toBeTruthy();
    const subs = await screen.findByText('starter');
    const row = subs.closest('tr') as HTMLElement;
    expect(within(row).getByText('2026-01-01')).toBeTruthy();
    expect(within(row).getByText('—')).toBeTruthy();
    expect(await screen.findByText('1500.25')).toBeTruthy();
    expect(screen.getByText('2026-11')).toBeTruthy();
    await screen.findByText('2026-11-03: 1234.5 api_calls');
    expect(container.querySelectorAll('rect')).toHaveLength(30);
  });

  it('switches to the previous month', async () => {
    const calls = mockApi(routes());
    render(<CustomerPage />);
    await screen.findByText('1500.25');
    fireEvent.click(screen.getByRole('button', { name: '‹ Previous' }));
    expect(await screen.findByText('2026-10')).toBeTruthy();
    await screen.findAllByText('No usage in this month.');
    expect(screen.queryByRole('combobox', { name: 'Meter' })).toBeNull();
    const paths = calls.map((c) => `${c.method} ${c.path}`);
    expect(paths).toContain(OCT_DAILY);
    expect(paths).toContain(OCT_TOTALS);
  });

  it('switches the chart meter', async () => {
    mockApi(routes());
    render(<CustomerPage />);
    await screen.findByText('2026-11-03: 1234.5 api_calls');
    fireEvent.change(screen.getByLabelText('Meter'), { target: { value: 'storage_gb' } });
    expect(await screen.findByText('2026-11-04: 9 storage_gb')).toBeTruthy();
  });

  it('shows an alert for an unknown customer', async () => {
    mockApi(routes({ 'GET /v1/customers/c-1': { status: 404, body: { message: 'Not Found', statusCode: 404 } } }));
    render(<CustomerPage />);
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((a) => a.textContent?.includes('Not Found'))).toBe(true);
  });

  it('keeps the rest of the page when daily usage fails', async () => {
    mockApi(routes({ [NOV_DAILY]: { status: 500, body: { message: 'database busy' } } }));
    render(<CustomerPage />);
    expect(await screen.findByRole('heading', { name: 'Acme' })).toBeTruthy();
    expect(await screen.findByText('starter')).toBeTruthy();
    expect((await screen.findByRole('alert')).textContent).toContain('database busy');
  });

  it('shows a customer name with HTML as text', async () => {
    const name = '<img src=x onerror="window.__xss=1">Acme';
    mockApi(routes({ 'GET /v1/customers/c-1': { body: { id: 'c-1', name } } }));
    const { container } = render(<CustomerPage />);
    expect(await screen.findByText(name)).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
  });
});
