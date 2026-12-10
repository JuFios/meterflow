import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import ApiKeysPage from '../app/api-keys/page';
import { mockApi } from './support/fetch';

const TAB_KEY = 'mf_0123456789abcdef_secret';

beforeEach(() => sessionStorage.setItem('mf_key', TAB_KEY));
afterEach(() => {
  jest.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

const view = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  prefix: `mf_${id}`,
  name,
  legacy: false,
  createdAt: '2026-12-01T10:00:00.000Z',
  lastUsedAt: null,
  revokedAt: null,
  ...extra,
});

const own = view('0123456789abcdef', 'ci');
const other = view('fedcba9876543210', 'deploy');
const two = [own, other];

describe('API keys list', () => {
  it('shows names, prefixes, times in UTC and the empty markers', async () => {
    mockApi({
      'GET /v1/api-keys': {
        body: [
          view('0123456789abcdef', 'ci', { lastUsedAt: '2026-12-02T11:30:00.000Z' }),
          view('fedcba9876543210', ''),
          view('aaaaaaaaaaaaaaaa', 'old', { revokedAt: '2026-12-03T08:05:00.000Z' }),
        ],
      },
    });
    render(<ApiKeysPage />);
    expect(await screen.findByText('mf_0123456789abcdef')).toBeTruthy();
    expect(screen.getAllByText('2026-12-01 10:00 UTC').length).toBeGreaterThan(0);
    expect(screen.getByText('2026-12-02 11:30 UTC')).toBeTruthy();
    expect(screen.getAllByText('never')).toHaveLength(2);
    expect(screen.getByText('(no name)')).toBeTruthy();
    expect(screen.getByText('revoked 2026-12-03 08:05 UTC')).toBeTruthy();
    expect(screen.getAllByText('active')).toHaveLength(2);
  });

  it('shows a key name as plain text', async () => {
    mockApi({ 'GET /v1/api-keys': { body: [view('1111111111111111', '<img src=x onerror=alert(1)>')] } });
    const { container } = render(<ApiKeysPage />);
    expect(await screen.findByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
  });

  it('offers no revoke button for revoked keys', async () => {
    const revoked = view('aaaaaaaaaaaaaaaa', 'old', { revokedAt: '2026-12-03T08:05:00.000Z' });
    mockApi({ 'GET /v1/api-keys': { body: [own, revoked] } });
    render(<ApiKeysPage />);
    await screen.findByText('mf_aaaaaaaaaaaaaaaa');
    expect(screen.getAllByRole('button', { name: 'Revoke' })).toHaveLength(1);
  });

  it('marks the key this tab uses', async () => {
    mockApi({ 'GET /v1/api-keys': { body: two } });
    render(<ApiKeysPage />);
    await screen.findByText('mf_fedcba9876543210');
    expect(screen.getAllByText('(this tab)')).toHaveLength(1);
    const row = screen.getByText('mf_0123456789abcdef').closest('tr') as HTMLElement;
    expect(row.textContent).toContain('(this tab)');
  });

  it('marks a legacy key by its exact value', async () => {
    sessionStorage.setItem('mf_key', 'legacy_1');
    mockApi({ 'GET /v1/api-keys': { body: [view('legacy_1', 'legacy', { legacy: true, prefix: 'legacy_1' })] } });
    render(<ApiKeysPage />);
    expect(await screen.findByText('(this tab)')).toBeTruthy();
  });

  it('shows the loading state', () => {
    // An answer that never comes: a canned one would arrive after the test, outside act().
    global.fetch = jest.fn(() => new Promise<Response>(() => undefined)) as typeof fetch;
    render(<ApiKeysPage />);
    expect(screen.getByText('Loading…')).toBeTruthy();
  });

  it('shows the empty state', async () => {
    mockApi({ 'GET /v1/api-keys': { body: [] } });
    render(<ApiKeysPage />);
    expect(await screen.findByText('No API keys.')).toBeTruthy();
  });

  it('shows a load error', async () => {
    mockApi({ 'GET /v1/api-keys': { status: 500, body: { message: 'boom' } } });
    render(<ApiKeysPage />);
    expect((await screen.findByRole('alert')).textContent).toContain('boom');
  });
});

describe('creating an API key', () => {
  const created = { ...view('bbbbbbbbbbbbbbbb', 'ci'), key: 'mf_bbbbbbbbbbbbbbbb_topsecret' };

  it('sends the name and shows the key once', async () => {
    const calls = mockApi({
      'GET /v1/api-keys': { body: two },
      'POST /v1/api-keys': { status: 201, body: created },
    });
    render(<ApiKeysPage />);
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'ci' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create key' }));
    const region = await screen.findByRole('region', { name: 'New API key mf_bbbbbbbbbbbbbbbb' });
    expect(region.textContent).toContain('mf_bbbbbbbbbbbbbbbb_topsecret');
    expect(region.textContent).toContain('It will not be shown again.');
    expect(JSON.parse(calls.find((c) => c.method === 'POST')?.body ?? '{}')).toEqual({ name: 'ci' });
    expect(JSON.stringify({ ...localStorage })).not.toContain('topsecret');
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('topsecret');
    await waitFor(() => expect(calls.filter((c) => c.method === 'GET')).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'I have stored it' }));
    expect(screen.queryByText(/topsecret/)).toBeNull();
  });

  it('uses the new key in this tab on request', async () => {
    mockApi({
      'GET /v1/api-keys': { body: two },
      'POST /v1/api-keys': { status: 201, body: created },
    });
    render(<ApiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Create key' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use this key in this tab' }));
    expect(sessionStorage.getItem('mf_key')).toBe('mf_bbbbbbbbbbbbbbbb_topsecret');
    expect(localStorage.length).toBe(0);
    await waitFor(() => expect(screen.queryByRole('region')).toBeNull());
  });

  it('shows a rejected name', async () => {
    mockApi({
      'GET /v1/api-keys': { body: two },
      'POST /v1/api-keys': { status: 400, body: { message: 'name is too long' } },
    });
    render(<ApiKeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Create key' }));
    expect((await screen.findByRole('alert')).textContent).toContain('name is too long');
  });
});

describe('revoking an API key', () => {
  const revokedOther = { ...other, revokedAt: '2026-12-10T09:00:00.000Z' };
  const rowButton = async () => {
    const row = (await screen.findByText('mf_fedcba9876543210')).closest('tr') as HTMLElement;
    return row.querySelector('button') as HTMLButtonElement;
  };

  it('sends nothing when the confirmation is declined', async () => {
    const calls = mockApi({ 'GET /v1/api-keys': { body: two } });
    jest.spyOn(window, 'confirm').mockReturnValue(false);
    render(<ApiKeysPage />);
    fireEvent.click(await rowButton());
    expect(window.confirm).toHaveBeenCalledWith(
      'Revoke key mf_fedcba9876543210? Requests with it are refused at once.',
    );
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('revokes once per double click and reloads the list', async () => {
    const calls = mockApi({
      'GET /v1/api-keys': [{ body: two }, { body: [own, revokedOther] }],
      'POST /v1/api-keys/fedcba9876543210/revoke': { body: revokedOther },
    });
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    render(<ApiKeysPage />);
    const button = await rowButton();
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await screen.findByText('revoked 2026-12-10 09:00 UTC')).toBeTruthy();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('shows the last-active-key refusal', async () => {
    mockApi({
      'GET /v1/api-keys': { body: two },
      'POST /v1/api-keys/fedcba9876543210/revoke': {
        status: 409,
        body: { message: 'cannot revoke the last active API key' },
      },
    });
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    render(<ApiKeysPage />);
    fireEvent.click(await rowButton());
    expect((await screen.findByRole('alert')).textContent).toContain('cannot revoke the last active API key');
  });

  it('warns when revoking the key of this tab and shows the rejection afterwards', async () => {
    mockApi({
      'GET /v1/api-keys': [{ body: two }, { status: 401, body: { message: 'Unauthorized' } }],
      'POST /v1/api-keys/0123456789abcdef/revoke': { body: { ...own, revokedAt: '2026-12-10T09:00:00.000Z' } },
    });
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    render(<ApiKeysPage />);
    const row = (await screen.findByText('mf_0123456789abcdef')).closest('tr') as HTMLElement;
    fireEvent.click(row.querySelector('button') as HTMLButtonElement);
    expect(window.confirm).toHaveBeenCalledWith(
      'Revoke key mf_0123456789abcdef? Requests with it are refused at once. ' +
        'This tab uses it and will need another key.',
    );
    expect((await screen.findByRole('alert')).textContent).toContain('The API key was rejected.');
  });
});
