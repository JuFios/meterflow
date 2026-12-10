import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import DeliveriesPage from '../app/webhooks/deliveries/page';
import { mockApi } from './support/fetch';

let search = '';
jest.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(search) }));

beforeEach(() => {
  search = '';
  sessionStorage.setItem('mf_key', 'k');
});
afterEach(() => {
  jest.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

const endpoints = [
  { id: '3', url: 'https://hooks.example.com/a', disabled_at: null },
  { id: '4', url: 'https://hooks.example.com/b', disabled_at: null },
];
const delivery = (id: number, over: Record<string, unknown> = {}) => ({
  id: String(id),
  endpointId: '3',
  webhookId: '00000000-0000-0000-0000-000000000001',
  type: 'invoice.issued',
  status: 'dead',
  attempts: 15,
  nextAttemptAt: '2026-12-02T10:00:00.000Z',
  lastError: 'http_status',
  httpStatus: 500,
  createdAt: '2026-12-01T10:00:00.000Z',
  deliveredAt: null,
  ...over,
});
const page = (from: number, count: number) => Array.from({ length: count }, (_, i) => delivery(from - i));
const LIST = '/v1/webhooks/deliveries';

describe('delivery log', () => {
  it('renders the rows', async () => {
    mockApi({
      'GET /v1/webhooks': { body: endpoints },
      [`GET ${LIST}?limit=50`]: {
        body: [
          delivery(42, { status: 'pending', attempts: 1, lastError: null, httpStatus: null }),
          delivery(41, {
            status: 'succeeded',
            httpStatus: 200,
            lastError: null,
            deliveredAt: '2026-12-01T11:30:00.000Z',
          }),
          delivery(40),
        ],
      },
    });
    render(<DeliveriesPage />);
    const rows = await screen.findAllByRole('row');
    expect(rows).toHaveLength(4);
    expect(rows[1].textContent).toContain('42');
    expect(rows[1].textContent).toContain('invoice.issued');
    expect(rows[1].textContent).toContain('pending');
    expect(rows[1].textContent).toContain('Next attempt 2026-12-02 10:00 UTC');
    expect(rows[2].textContent).toContain('succeeded');
    expect(rows[2].textContent).toContain('Delivered 2026-12-01 11:30 UTC');
    expect(rows[3].textContent).toContain('dead');
    expect(rows[3].textContent).toContain('15');
    expect(rows[3].textContent).toContain('http_status');
    expect(rows[3].textContent).toContain('500');
  });

  it('filters by status from the first page', async () => {
    const calls = mockApi({
      'GET /v1/webhooks': { body: endpoints },
      [`GET ${LIST}?limit=50`]: { body: [delivery(1, { status: 'pending' })] },
      [`GET ${LIST}?status=dead&limit=50`]: { body: [delivery(2)] },
    });
    render(<DeliveriesPage />);
    await screen.findByText('pending', { selector: 'td' });
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'dead' } });
    await screen.findByText('dead', { selector: 'td' });
    expect(calls.some((c) => c.path === `${LIST}?status=dead&limit=50`)).toBe(true);
    expect(screen.queryByText('pending', { selector: 'td' })).toBeNull();
  });

  it('starts with the endpoint of the search parameter', async () => {
    search = 'endpointId=3';
    const calls = mockApi({
      'GET /v1/webhooks': { body: endpoints },
      [`GET ${LIST}?endpointId=3&limit=50`]: { body: [delivery(1)] },
    });
    render(<DeliveriesPage />);
    await screen.findByRole('table');
    expect(calls.filter((c) => c.path.startsWith(LIST)).map((c) => c.path)).toEqual([`${LIST}?endpointId=3&limit=50`]);
    expect((screen.getByLabelText('Endpoint') as HTMLSelectElement).value).toBe('3');
    expect(screen.getByRole('option', { name: 'https://hooks.example.com/b' })).toBeTruthy();
  });

  it('follows the endpoint of the search parameter when it changes while the page is open', async () => {
    search = 'endpointId=3';
    const calls = mockApi({
      'GET /v1/webhooks': { body: endpoints },
      [`GET ${LIST}?endpointId=3&limit=50`]: { body: [delivery(5)] },
      [`GET ${LIST}?limit=50`]: { body: [delivery(6), delivery(5)] },
    });
    const { rerender } = render(<DeliveriesPage />);
    await screen.findByText('5', { selector: 'td' });
    search = '';
    rerender(<DeliveriesPage />);
    await screen.findByText('6', { selector: 'td' });
    expect((screen.getByRole('combobox', { name: 'Endpoint' }) as HTMLSelectElement).value).toBe('');
    expect(calls.map((c) => c.path)).toContain(`${LIST}?limit=50`);
  });

  it('combines the filters in a fixed order', async () => {
    const calls = mockApi({
      'GET /v1/webhooks': { body: endpoints },
      [`GET ${LIST}?limit=50`]: { body: [] },
      [`GET ${LIST}?endpointId=4&limit=50`]: { body: [] },
      [`GET ${LIST}?status=dead&endpointId=4&limit=50`]: { body: [] },
    });
    render(<DeliveriesPage />);
    await screen.findByText('No deliveries.');
    await screen.findByRole('option', { name: 'https://hooks.example.com/b' });
    fireEvent.change(screen.getByLabelText('Endpoint'), { target: { value: '4' } });
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'dead' } });
    await waitFor(() => expect(calls.some((c) => c.path === `${LIST}?status=dead&endpointId=4&limit=50`)).toBe(true));
  });

  it('loads older rows with the id of the last row and appends them', async () => {
    const calls = mockApi({
      'GET /v1/webhooks': { body: endpoints },
      [`GET ${LIST}?limit=50`]: { body: page(100, 50) },
      [`GET ${LIST}?before=51&limit=50`]: { body: page(50, 3) },
    });
    render(<DeliveriesPage />);
    await screen.findByText('100', { selector: 'td' });
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await screen.findByText('48', { selector: 'td' });
    expect(calls.some((c) => c.path === `${LIST}?before=51&limit=50`)).toBe(true);
    expect(screen.getByText('100', { selector: 'td' })).toBeTruthy();
    expect(screen.getAllByRole('row')).toHaveLength(1 + 53);
    expect(screen.queryByRole('button', { name: 'Older' })).toBeNull();
  });

  it('drops an older page that arrives after the filter changed', async () => {
    mockApi({
      'GET /v1/webhooks': { body: endpoints },
      [`GET ${LIST}?limit=50`]: { body: page(100, 50) },
      [`GET ${LIST}?before=51&limit=50`]: { body: page(50, 3) },
      [`GET ${LIST}?status=dead&limit=50`]: { body: page(10, 2) },
    });
    const fake = global.fetch as jest.Mock;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('before=')) await held;
      return fake(input, init);
    }) as unknown as typeof fetch;
    render(<DeliveriesPage />);
    await screen.findByText('100', { selector: 'td' });
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: 'dead' } });
    await screen.findByText('9', { selector: 'td' });
    release();
    await waitFor(() => expect(fake.mock.calls.some(([u]) => String(u).includes('before=51'))).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getAllByRole('row')).toHaveLength(1 + 2);
    expect(screen.queryByText('48', { selector: 'td' })).toBeNull();
  });

  it('has no Older button after a short page', async () => {
    mockApi({ 'GET /v1/webhooks': { body: endpoints }, [`GET ${LIST}?limit=50`]: { body: page(10, 3) } });
    render(<DeliveriesPage />);
    await screen.findByRole('table');
    expect(screen.queryByRole('button', { name: 'Older' })).toBeNull();
  });

  it('expands the attempts of a delivery', async () => {
    mockApi({
      'GET /v1/webhooks': { body: endpoints },
      [`GET ${LIST}?limit=50`]: { body: [delivery(41)] },
      [`GET ${LIST}/41/attempts`]: {
        body: [{ startedAt: '2026-12-01T10:00:00.000Z', durationMs: 1200, httpStatus: 500, error: 'timeout' }],
      },
    });
    render(<DeliveriesPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Attempts' }));
    expect(await screen.findByText('timeout')).toBeTruthy();
    expect(screen.getByText('1200')).toBeTruthy();
    expect(screen.getAllByText('500').length).toBeGreaterThan(1);
    expect(screen.getByText('2026-12-01 10:00 UTC')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Attempts' }));
    expect(screen.queryByText('timeout')).toBeNull();
  });

  it('shows that a delivery has no attempts yet', async () => {
    mockApi({
      'GET /v1/webhooks': { body: endpoints },
      [`GET ${LIST}?limit=50`]: { body: [delivery(41)] },
      [`GET ${LIST}/41/attempts`]: { body: [] },
    });
    render(<DeliveriesPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Attempts' }));
    expect(await screen.findByText('No attempts yet.')).toBeTruthy();
  });

  it('shows an error loading the attempts', async () => {
    mockApi({
      'GET /v1/webhooks': { body: endpoints },
      [`GET ${LIST}?limit=50`]: { body: [delivery(41)] },
      [`GET ${LIST}/41/attempts`]: { status: 500, body: { message: 'attempts busy' } },
    });
    render(<DeliveriesPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Attempts' }));
    expect(await screen.findByText('attempts busy')).toBeTruthy();
  });

  it('offers Retry only on dead rows, one POST per double click, then shows pending', async () => {
    const calls = mockApi({
      'GET /v1/webhooks': { body: endpoints },
      [`GET ${LIST}?limit=50`]: [
        { body: [delivery(2, { status: 'succeeded' }), delivery(1)] },
        { body: [delivery(2, { status: 'succeeded' }), delivery(1, { status: 'pending', attempts: 0 })] },
      ],
      [`POST ${LIST}/1/retry`]: { body: { id: '1', status: 'pending', nextAttemptAt: '2026-12-10T10:00:00.000Z' } },
    });
    render(<DeliveriesPage />);
    const buttons = await screen.findAllByRole('button', { name: 'Retry' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[0]);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull());
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    const row = screen.getAllByRole('row')[2];
    expect(within(row).getByText('pending')).toBeTruthy();
  });

  it('retries a row of an older page in place and keeps the older pages', async () => {
    const calls = mockApi({
      'GET /v1/webhooks': { body: endpoints },
      [`GET ${LIST}?limit=50`]: { body: page(100, 50).map((d) => ({ ...d, status: 'succeeded' })) },
      [`GET ${LIST}?before=51&limit=50`]: { body: page(50, 3) },
      [`POST ${LIST}/49/retry`]: { body: { id: '49', status: 'pending', nextAttemptAt: '2026-12-10T10:00:00.000Z' } },
    });
    render(<DeliveriesPage />);
    await screen.findByText('100', { selector: 'td' });
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await screen.findByText('49', { selector: 'td' });
    const row = () => screen.getByText('49', { selector: 'td' }).closest('tr') as HTMLElement;
    fireEvent.click(within(row()).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(within(row()).getByText('pending')).toBeTruthy());
    expect(within(row()).getByText('Next attempt 2026-12-10 10:00 UTC')).toBeTruthy();
    expect(within(row()).queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.getAllByRole('row')).toHaveLength(1 + 53);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('shows each delivery once when a retry moves an older row up into the first page', async () => {
    const first = page(200, 50);
    mockApi({
      'GET /v1/webhooks': { body: endpoints },
      [`GET ${LIST}?status=dead&limit=50`]: [{ body: first }, { body: [...first.slice(1), delivery(100)] }],
      [`GET ${LIST}?status=dead&before=151&limit=50`]: { body: page(100, 2) },
      [`POST ${LIST}/200/retry`]: { body: { id: '200', status: 'pending', nextAttemptAt: '2026-12-10T10:00:00.000Z' } },
    });
    search = '';
    render(<DeliveriesPage />);
    fireEvent.change(await screen.findByRole('combobox', { name: 'Status' }), { target: { value: 'dead' } });
    await screen.findByText('200', { selector: 'td' });
    fireEvent.click(screen.getByRole('button', { name: 'Older' }));
    await screen.findByText('99', { selector: 'td' });
    const retried = screen.getByText('200', { selector: 'td' }).closest('tr') as HTMLElement;
    fireEvent.click(within(retried).getByText('Retry'));
    await waitFor(() => expect(screen.queryByText('200', { selector: 'td' })).toBeNull());
    expect(screen.getAllByText('100', { selector: 'td' })).toHaveLength(1);
    expect(screen.getAllByRole('row')).toHaveLength(1 + 51);
  });

  it('shows why a retry was refused', async () => {
    mockApi({
      'GET /v1/webhooks': { body: endpoints },
      [`GET ${LIST}?limit=50`]: { body: [delivery(1)] },
      [`POST ${LIST}/1/retry`]: { status: 409, body: { message: 'endpoint is disabled' } },
    });
    render(<DeliveriesPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('endpoint is disabled')).toBeTruthy();
  });

  it('shows the empty state', async () => {
    mockApi({ 'GET /v1/webhooks': { body: endpoints }, [`GET ${LIST}?limit=50`]: { body: [] } });
    render(<DeliveriesPage />);
    expect(await screen.findByText('No deliveries.')).toBeTruthy();
  });

  it('shows loading, then the error', async () => {
    mockApi({
      'GET /v1/webhooks': { body: endpoints },
      [`GET ${LIST}?limit=50`]: { status: 500, body: { message: 'database busy' } },
    });
    render(<DeliveriesPage />);
    expect(screen.getByRole('status')).toBeTruthy();
    expect((await screen.findByRole('alert')).textContent).toContain('database busy');
  });
});
