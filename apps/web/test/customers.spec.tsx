import { act, fireEvent, render, screen } from '@testing-library/react';
import { setApiKey } from '../app/api';
import CustomersPage from '../app/page';
import { mockApi } from './support/fetch';

beforeEach(() => sessionStorage.setItem('mf_key', 'k'));
afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe('customers page', () => {
  it('shows a customer name containing HTML as text', async () => {
    const name = '<img src=x onerror="window.__xss=1">Acme';
    mockApi({ 'GET /v1/customers': { body: [{ id: 'c1', name }] } });

    const { container } = render(<CustomersPage />);

    expect(await screen.findByText(name)).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
  });

  it('links the name to the customer page', async () => {
    mockApi({ 'GET /v1/customers': { body: [{ id: 'c1', name: 'Acme' }] } });
    render(<CustomersPage />);
    const link = await screen.findByRole('link', { name: 'Acme' });
    expect(link.getAttribute('href')).toBe('/customers/c1');
  });

  it('shows loading, then the empty state', async () => {
    mockApi({ 'GET /v1/customers': { body: [] } });
    render(<CustomersPage />);
    expect(screen.getByRole('status')).toBeTruthy();
    expect(await screen.findByText('No customers yet.')).toBeTruthy();
  });

  it('shows an error with a retry when the API fails', async () => {
    mockApi({
      'GET /v1/customers': [
        { status: 500, body: { message: 'database busy' } },
        { body: [{ id: 'c1', name: 'Acme' }] },
      ],
    });
    render(<CustomersPage />);
    expect((await screen.findByRole('alert')).textContent).toContain('database busy');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Acme')).toBeTruthy();
  });

  it('says the key was rejected on 401', async () => {
    mockApi({ 'GET /v1/customers': { status: 401, body: { message: 'Unauthorized' } } });
    render(<CustomersPage />);
    expect((await screen.findByRole('alert')).textContent).toContain('The API key was rejected.');
  });

  it('shows the add failure from the API', async () => {
    mockApi({
      'GET /v1/customers': { body: [] },
      'POST /v1/customers': { status: 400, body: { message: 'name required' } },
    });
    render(<CustomersPage />);
    await screen.findByText('No customers yet.');
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect((await screen.findByRole('alert')).textContent).toContain('name required');
  });

  it('adds one customer for a double click, then lists it', async () => {
    const calls = mockApi({
      'GET /v1/customers': [{ body: [] }, { body: [{ id: 'c1', name: 'Acme' }] }],
      'POST /v1/customers': { status: 201, body: { id: 'c1', name: 'Acme' } },
    });
    render(<CustomersPage />);
    await screen.findByText('No customers yet.');
    fireEvent.change(screen.getByPlaceholderText('New customer'), { target: { value: 'Acme' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByRole('link', { name: 'Acme' })).toBeTruthy();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect((screen.getByPlaceholderText('New customer') as HTMLInputElement).value).toBe('');
  });

  it('keeps a 10,000-character name in one wrapping text node', async () => {
    const name = 'x'.repeat(10000);
    mockApi({ 'GET /v1/customers': { body: [{ id: 'c1', name }] } });
    render(<CustomersPage />);
    const item = (await screen.findAllByRole('listitem'))[0];
    expect(item.textContent).toBe(name);
    expect(item.style.overflowWrap).toBe('anywhere');
  });

  it('asks for a key when none is set', async () => {
    sessionStorage.clear();
    const calls = mockApi({ 'GET /v1/customers': { body: [] } });
    render(<CustomersPage />);
    expect((await screen.findByRole('alert')).textContent).toContain('Enter an API key above.');
    expect(calls).toHaveLength(0);
  });

  it('reloads when the key changes', async () => {
    sessionStorage.clear();
    mockApi({ 'GET /v1/customers': { body: [{ id: 'c1', name: 'Acme' }] } });
    render(<CustomersPage />);
    await screen.findByRole('alert');
    act(() => setApiKey('k'));
    expect(await screen.findByText('Acme')).toBeTruthy();
  });
});
