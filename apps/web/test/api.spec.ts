import { api, ApiError, setApiKey } from '../app/api';
import { mockApi } from './support/fetch';

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

async function failure(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (e) {
    return e as ApiError;
  }
  throw new Error('expected the call to fail');
}

describe('api', () => {
  beforeEach(() => sessionStorage.setItem('mf_key', 'k'));

  it('turns a non-JSON error body into an HTTP status message', async () => {
    mockApi({ 'GET /x': { status: 500, text: 'oops' } });
    const e = await failure(api('/x'));
    expect(e).toBeInstanceOf(ApiError);
    expect(e.status).toBe(500);
    expect(e.message).toBe('HTTP 500');
  });

  it('uses the first message of an array', async () => {
    mockApi({ 'GET /x': { status: 400, body: { message: ['name required'] } } });
    expect((await failure(api('/x'))).message).toBe('name required');
  });

  it('uses a string message', async () => {
    mockApi({ 'GET /x': { status: 400, body: { message: 'bad month' } } });
    expect((await failure(api('/x'))).message).toBe('bad month');
  });

  it('reports a rejected key on 401', async () => {
    mockApi({ 'GET /x': { status: 401, body: { message: 'Unauthorized' } } });
    const e = await failure(api('/x'));
    expect(e.status).toBe(401);
    expect(e.message).toBe('The API key was rejected.');
  });

  it('reports an unreachable API as status 0', async () => {
    mockApi({ 'GET /x': 'network-error' });
    const e = await failure(api('/x'));
    expect(e.status).toBe(0);
    expect(e.message).toBe('The API cannot be reached.');
  });

  it('rejects an invalid success body', async () => {
    mockApi({ 'GET /x': { text: '<html>' } });
    const e = await failure(api('/x'));
    expect(e.status).toBe(200);
    expect(e.message).toBe('The API sent an invalid response.');
  });

  it('asks for a key without calling fetch when none is set', async () => {
    sessionStorage.clear();
    const calls = mockApi({ 'GET /x': { body: {} } });
    const e = await failure(api('/x'));
    expect(e.status).toBe(401);
    expect(e.message).toBe('Enter an API key above.');
    expect(calls).toHaveLength(0);
  });

  it('reads the key from sessionStorage, not localStorage', async () => {
    localStorage.setItem('mf_key', 'other');
    const calls = mockApi({ 'GET /x': { body: {} } });
    await api('/x');
    expect(calls[0].headers['x-api-key']).toBe('k');
  });

  it('sends content-type only with a body', async () => {
    const calls = mockApi({ 'GET /x': { body: {} }, 'POST /x': { body: {} } });
    await api('/x');
    await api('/x', { method: 'POST', body: '{}' });
    expect(calls[0].headers['content-type']).toBeUndefined();
    expect(calls[1].headers['content-type']).toBe('application/json');
  });
});

describe('setApiKey', () => {
  it('fires one mf-key event', () => {
    const listener = jest.fn();
    window.addEventListener('mf-key', listener);
    setApiKey('k');
    window.removeEventListener('mf-key', listener);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem('mf_key')).toBe('k');
  });

  it('stores the key without surrounding whitespace', () => {
    setApiKey('  mf_abc\n');
    expect(sessionStorage.getItem('mf_key')).toBe('mf_abc');
  });
});
