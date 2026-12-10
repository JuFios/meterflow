import { act, fireEvent, render, screen } from '@testing-library/react';
import { setApiKey } from '../app/api';
import { KeyBar } from '../app/lib/key-bar';

afterEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

describe('key bar', () => {
  it('shows the key this tab already uses', () => {
    sessionStorage.setItem('mf_key', 'mf_a_b');
    render(<KeyBar />);
    expect((screen.getByLabelText('API key') as HTMLInputElement).value).toBe('mf_a_b');
  });

  it('keeps a key for this tab when the button is pressed', () => {
    render(<KeyBar />);
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: ' mf_a_b ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use key' }));
    expect(sessionStorage.getItem('mf_key')).toBe('mf_a_b');
    expect(localStorage.length).toBe(0);
  });

  it('keeps a key for this tab when Enter is pressed in the field', () => {
    const changed = jest.fn();
    window.addEventListener('mf-key', changed);
    render(<KeyBar />);
    const input = screen.getByLabelText('API key');
    fireEvent.change(input, { target: { value: 'mf_a_b' } });
    fireEvent.submit(input);
    expect(sessionStorage.getItem('mf_key')).toBe('mf_a_b');
    expect(changed).toHaveBeenCalledTimes(1);
    window.removeEventListener('mf-key', changed);
  });

  it('shows a key set elsewhere in the tab', () => {
    render(<KeyBar />);
    act(() => setApiKey('mf_new_key'));
    expect((screen.getByLabelText('API key') as HTMLInputElement).value).toBe('mf_new_key');
  });
});
