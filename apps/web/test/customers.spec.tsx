import { render, screen } from '@testing-library/react';
import CustomersPage from '../app/page';
import { mockApi } from './support/fetch';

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
});
