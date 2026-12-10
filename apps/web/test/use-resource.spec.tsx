import { act, fireEvent, render, screen } from '@testing-library/react';
import { setApiKey } from '../app/api';
import { useResource } from '../app/lib/use-resource';
import { ResourceView } from '../app/lib/states';
import { mockApi } from './support/fetch';

function Probe({ path }: { path: string }) {
  const resource = useResource<{ name: string }>(path);
  return <ResourceView resource={resource}>{(data) => <p>{data.name}</p>}</ResourceView>;
}

beforeEach(() => sessionStorage.setItem('mf_key', 'k'));
afterEach(() => sessionStorage.clear());

/** Records what every render of the hook returned, effects or not. */
function Recorder({ path, seen }: { path: string; seen: string[] }) {
  const resource = useResource<{ name: string }>(path);
  seen.push(`${path}:${resource.state}:${resource.data?.name ?? ''}`);
  return null;
}

describe('useResource', () => {
  it('never renders the previous data under a new path, not even for one render', async () => {
    mockApi({ 'GET /v1/a': { body: { name: 'first' } } });
    const seen: string[] = [];
    const { rerender } = render(<Recorder path="/v1/a" seen={seen} />);
    await act(async () => {});
    expect(seen).toContain('/v1/a:ready:first');
    global.fetch = jest.fn(() => new Promise<Response>(() => undefined)) as typeof fetch;
    rerender(<Recorder path="/v1/b" seen={seen} />);
    expect(seen.filter((s) => s.startsWith('/v1/b'))).toEqual(expect.arrayContaining(['/v1/b:loading:']));
    expect(seen.filter((s) => s.startsWith('/v1/b:ready'))).toEqual([]);
  });

  it("never renders the previous key's data after the key changed, not even for one render", async () => {
    mockApi({ 'GET /v1/a': { body: { name: 'tenant one' } } });
    const seen: string[] = [];
    render(<Recorder path="/v1/a" seen={seen} />);
    await act(async () => {});
    global.fetch = jest.fn(() => new Promise<Response>(() => undefined)) as typeof fetch;
    const before = seen.length;
    act(() => setApiKey('other'));
    expect(seen.slice(before)).not.toContain('/v1/a:ready:tenant one');
  });

  it('shows loading instead of the previous data while a new path loads', async () => {
    mockApi({ 'GET /v1/a': { body: { name: 'first' } } });
    const { rerender } = render(<Probe path="/v1/a" />);
    await screen.findByText('first');
    global.fetch = jest.fn(() => new Promise<Response>(() => undefined)) as typeof fetch;
    rerender(<Probe path="/v1/b" />);
    expect(screen.queryByText('first')).toBeNull();
    expect(screen.getByRole('status')).toBeTruthy();
  });

  it('drops the data of the previous key when the key changes', async () => {
    mockApi({ 'GET /v1/a': { body: { name: 'tenant one' } } });
    render(<Probe path="/v1/a" />);
    await screen.findByText('tenant one');
    global.fetch = jest.fn(() => new Promise<Response>(() => undefined)) as typeof fetch;
    act(() => setApiKey('other'));
    expect(screen.queryByText('tenant one')).toBeNull();
    expect(screen.getByRole('status')).toBeTruthy();
  });

  it('shows loading while a retry after an error is in flight', async () => {
    mockApi({ 'GET /v1/a': { status: 500, body: { message: 'database busy' } } });
    render(<Probe path="/v1/a" />);
    await screen.findByRole('alert');
    global.fetch = jest.fn(() => new Promise<Response>(() => undefined)) as typeof fetch;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
