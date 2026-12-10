import { act, renderHook } from '@testing-library/react';
import { ApiError } from '../app/api';
import { useAction } from '../app/lib/action';

describe('useAction', () => {
  it('calls fn once for two runs in the same tick', async () => {
    let release: () => void = () => undefined;
    const fn = jest.fn(() => new Promise<void>((resolve) => (release = resolve)));
    const { result } = renderHook(() => useAction(fn));

    let results: boolean[] = [];
    await act(async () => {
      const first = result.current.run();
      const second = result.current.run();
      release();
      results = [await first, await second];
    });

    expect(fn).toHaveBeenCalledTimes(1);
    expect(results).toEqual([true, false]);
  });

  it('sets the error of a rejected ApiError and resolves false', async () => {
    const { result } = renderHook(() => useAction(async () => Promise.reject(new ApiError(409, 'conflict'))));
    let ok = true;
    await act(async () => {
      ok = await result.current.run();
    });
    expect(ok).toBe(false);
    expect(result.current.error?.status).toBe(409);
    expect(result.current.error?.message).toBe('conflict');
  });

  it('wraps other failures and clears the error on the next run', async () => {
    const fn = jest.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(undefined);
    const { result } = renderHook(() => useAction(fn));
    await act(async () => {
      await result.current.run();
    });
    expect(result.current.error?.status).toBe(0);
    expect(result.current.error?.message).toBe('boom');
    await act(async () => {
      expect(await result.current.run()).toBe(true);
    });
    expect(result.current.error).toBeNull();
  });

  it('is pending while running and not after', async () => {
    let release: () => void = () => undefined;
    const { result } = renderHook(() => useAction(() => new Promise<void>((resolve) => (release = resolve))));
    expect(result.current.pending).toBe(false);
    let promise: Promise<boolean> = Promise.resolve(false);
    act(() => {
      promise = result.current.run();
    });
    expect(result.current.pending).toBe(true);
    await act(async () => {
      release();
      await promise;
    });
    expect(result.current.pending).toBe(false);
  });
});
