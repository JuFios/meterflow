import { fireEvent, render, screen } from '@testing-library/react';
import { SecretOnce } from '../app/lib/secret-once';

afterEach(() => {
  jest.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe('SecretOnce', () => {
  it('shows the secret with the warning and extra content', () => {
    render(
      <SecretOnce label="Signing secret for x" secret="whsec_abc" onDismiss={() => undefined}>
        <p>extra line</p>
      </SecretOnce>,
    );
    const region = screen.getByRole('region', { name: 'Signing secret for x' });
    expect(region.textContent).toContain('Copy this secret now. It will not be shown again.');
    expect(region.querySelector('code')?.textContent).toBe('whsec_abc');
    expect(screen.getByText('extra line')).toBeTruthy();
  });

  it('calls onDismiss from the button', () => {
    const onDismiss = jest.fn();
    render(<SecretOnce label="s" secret="whsec_abc" onDismiss={onDismiss} />);
    fireEvent.click(screen.getByRole('button', { name: 'I have stored it' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('writes nothing to storage or the console', () => {
    const log = jest.spyOn(console, 'log');
    const info = jest.spyOn(console, 'info');
    render(<SecretOnce label="s" secret="whsec_abc" onDismiss={() => undefined} />);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('whsec_');
    expect(JSON.stringify({ ...localStorage })).not.toContain('whsec_');
    expect(log).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });
});
