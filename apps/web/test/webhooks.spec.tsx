import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import WebhooksPage from '../app/webhooks/page';
import { mockApi } from './support/fetch';

beforeEach(() => sessionStorage.setItem('mf_key', 'k'));
afterEach(() => {
  jest.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

const endpoint = (id: string, url: string, disabled_at: string | null = null) => ({ id, url, disabled_at });
const one = [endpoint('3', 'https://hooks.example.com/a')];

describe('webhook endpoints', () => {
  it('shows tenant-controlled URLs as plain text', async () => {
    mockApi({
      'GET /v1/webhooks': {
        body: [endpoint('1', 'javascript:alert(1)'), endpoint('2', 'https://x.example/?<b>hi</b>')],
      },
    });
    const { container } = render(<WebhooksPage />);
    expect(await screen.findByText('javascript:alert(1)')).toBeTruthy();
    expect(screen.getByText('https://x.example/?<b>hi</b>')).toBeTruthy();
    expect(container.querySelector('a[href^="javascript"]')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
  });

  it('shows a disabled endpoint without actions', async () => {
    mockApi({
      'GET /v1/webhooks': { body: [endpoint('1', 'https://off.example', '2026-12-01T10:00:00.000Z')] },
    });
    render(<WebhooksPage />);
    expect(await screen.findByText('disabled 2026-12-01 10:00 UTC')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Rotate secret' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Disable' })).toBeNull();
  });

  it('counts the enabled endpoints', async () => {
    mockApi({
      'GET /v1/webhooks': {
        body: [
          endpoint('1', 'https://a.example'),
          endpoint('2', 'https://b.example'),
          endpoint('3', 'https://c.example', '2026-12-01T10:00:00.000Z'),
        ],
      },
    });
    render(<WebhooksPage />);
    expect(await screen.findByText('2 of 20 enabled endpoints')).toBeTruthy();
  });

  it('links each endpoint to its deliveries', async () => {
    mockApi({ 'GET /v1/webhooks': { body: one } });
    render(<WebhooksPage />);
    const link = await screen.findByRole('link', { name: 'Deliveries' });
    expect(link.getAttribute('href')).toBe('/webhooks/deliveries?endpointId=3');
  });

  it('shows the empty state', async () => {
    mockApi({ 'GET /v1/webhooks': { body: [] } });
    render(<WebhooksPage />);
    expect(await screen.findByText('No webhook endpoints yet.')).toBeTruthy();
  });

  it('shows the signing secret once after creating', async () => {
    const calls = mockApi({
      'GET /v1/webhooks': { body: one },
      'POST /v1/webhooks': { status: 201, body: { id: '4', url: 'https://new.example', secret: 'whsec_abc' } },
    });
    render(<WebhooksPage />);
    fireEvent.change(await screen.findByPlaceholderText('https://…'), { target: { value: 'https://new.example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add endpoint' }));
    const region = await screen.findByRole('region', { name: 'Signing secret for https://new.example' });
    expect(region.textContent).toContain('whsec_abc');
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('whsec_');
    expect(JSON.stringify({ ...localStorage })).not.toContain('whsec_');
    await waitFor(() => expect(calls.filter((c) => c.path === '/v1/webhooks' && c.method === 'GET')).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'I have stored it' }));
    expect(screen.queryByText(/whsec_abc/)).toBeNull();
  });

  it('shows a rejected destination', async () => {
    mockApi({
      'GET /v1/webhooks': { body: [] },
      'POST /v1/webhooks': { status: 400, body: { message: 'destination is not allowed' } },
    });
    render(<WebhooksPage />);
    fireEvent.change(await screen.findByPlaceholderText('https://…'), { target: { value: 'http://10.0.0.1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add endpoint' }));
    expect((await screen.findByRole('alert')).textContent).toContain('destination is not allowed');
  });

  it('shows the endpoint limit', async () => {
    mockApi({
      'GET /v1/webhooks': { body: [] },
      'POST /v1/webhooks': { status: 409, body: { message: 'a tenant may have at most 20 enabled webhook endpoints' } },
    });
    render(<WebhooksPage />);
    fireEvent.change(await screen.findByPlaceholderText('https://…'), { target: { value: 'https://n.example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add endpoint' }));
    expect((await screen.findByRole('alert')).textContent).toContain('at most 20 enabled webhook endpoints');
  });

  it('rotates a secret and says how long the previous one stays valid', async () => {
    mockApi({
      'GET /v1/webhooks': { body: one },
      'POST /v1/webhooks/3/rotate-secret': {
        body: { id: '3', secret: 'whsec_new', previousSecretExpiresAt: '2026-12-11T10:00:00.000Z' },
      },
    });
    render(<WebhooksPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate secret' }));
    const region = await screen.findByRole('region', { name: 'New signing secret for https://hooks.example.com/a' });
    expect(region.textContent).toContain('whsec_new');
    expect(region.textContent).toContain('The previous secret stays valid until 2026-12-11 10:00 UTC.');
  });

  it('says when there was no previous secret', async () => {
    mockApi({
      'GET /v1/webhooks': { body: one },
      'POST /v1/webhooks/3/rotate-secret': { body: { id: '3', secret: 'whsec_new', previousSecretExpiresAt: null } },
    });
    render(<WebhooksPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate secret' }));
    expect(await screen.findByText('There was no previous secret.')).toBeTruthy();
  });

  it('shows the error of rotating a disabled endpoint', async () => {
    mockApi({
      'GET /v1/webhooks': { body: one },
      'POST /v1/webhooks/3/rotate-secret': { status: 409, body: { message: 'endpoint is disabled' } },
    });
    render(<WebhooksPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate secret' }));
    expect((await screen.findByRole('alert')).textContent).toContain('endpoint is disabled');
  });

  it('sends nothing when the disable confirmation is declined', async () => {
    const calls = mockApi({ 'GET /v1/webhooks': { body: one } });
    jest.spyOn(window, 'confirm').mockReturnValue(false);
    render(<WebhooksPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Disable' }));
    expect(window.confirm).toHaveBeenCalledWith(
      'Disable this endpoint? Its pending deliveries are cancelled and it cannot be enabled again.',
    );
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('disables once per double click, reports the cancelled deliveries and reloads', async () => {
    const calls = mockApi({
      'GET /v1/webhooks': [{ body: one }, { body: [endpoint('3', one[0].url, '2026-12-10T09:00:00.000Z')] }],
      'POST /v1/webhooks/3/disable': {
        body: { id: '3', disabledAt: '2026-12-10T09:00:00.000Z', cancelledDeliveries: 3 },
      },
    });
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    render(<WebhooksPage />);
    const button = await screen.findByRole('button', { name: 'Disable' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await screen.findByText('Disabled; 3 pending deliveries cancelled.')).toBeTruthy();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(await screen.findByText('disabled 2026-12-10 09:00 UTC')).toBeTruthy();
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(2);
  });
});
