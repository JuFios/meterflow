import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { setApiKey } from '../app/api';
import { KeyScope } from '../app/lib/key-scope';

afterEach(() => sessionStorage.clear());

function Counter() {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount((c) => c + 1)}>clicked {count}</button>;
}

describe('key scope', () => {
  it('starts the page again when the key changes, so nothing of the previous tenant stays on screen', () => {
    render(
      <KeyScope>
        <Counter />
      </KeyScope>,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByRole('button').textContent).toBe('clicked 1');
    act(() => setApiKey('other'));
    expect(screen.getByRole('button').textContent).toBe('clicked 0');
  });

  it('keeps the page when the same key is entered again, so a secret shown once is not lost', () => {
    setApiKey('same');
    render(
      <KeyScope>
        <Counter />
      </KeyScope>,
    );
    fireEvent.click(screen.getByRole('button'));
    act(() => setApiKey('same'));
    expect(screen.getByRole('button').textContent).toBe('clicked 1');
  });
});
