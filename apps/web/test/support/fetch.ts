/** A canned answer of the fake API: a JSON body, a text body, or a network failure. */
export type FakeResponse = { status?: number; body?: unknown; text?: string } | 'network-error';

export interface FetchCall {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
}

/**
 * Replaces `fetch` with a fake API keyed by `"METHOD /path?query"` (the path without the origin). A value may be a
 * list, answered in order with the last one repeated. Unknown requests answer 404. Returns the calls made.
 */
export function mockApi(routes: Record<string, FakeResponse | FakeResponse[]>): FetchCall[] {
  const calls: FetchCall[] = [];
  const served = new Map<string, number>();
  global.fetch = jest.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? 'GET').toUpperCase();
    const route = `${method} ${url.pathname}${url.search}`;
    calls.push({
      method,
      path: `${url.pathname}${url.search}`,
      headers: { ...(init.headers as Record<string, string>) },
      body: typeof init.body === 'string' ? init.body : undefined,
    });
    const configured = routes[route];
    const list = configured === undefined ? [{ status: 404, body: { message: 'Not Found' } }] : [configured].flat();
    const index = served.get(route) ?? 0;
    served.set(route, index + 1);
    const answer = list[Math.min(index, list.length - 1)];
    if (answer === 'network-error') throw new TypeError('Failed to fetch');
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.body ?? null);
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => JSON.parse(text),
      text: async () => text,
    } as Response;
  }) as typeof fetch;
  return calls;
}
