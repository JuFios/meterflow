export const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

const KEY_STORAGE = 'mf_key';

/** A failed API call. Status 0 means the API could not be reached. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** The tenant's API key for this browser tab (sessionStorage: it is gone when the tab closes). */
export function getApiKey(): string {
  return sessionStorage.getItem(KEY_STORAGE) ?? '';
}

/** Keeps the key for this browser tab only; pasted surrounding whitespace is dropped. */
export function setApiKey(value: string): void {
  const key = value.trim();
  if (key) sessionStorage.setItem(KEY_STORAGE, key);
  else sessionStorage.removeItem(KEY_STORAGE);
  window.dispatchEvent(new Event('mf-key'));
}

function errorMessage(body: unknown, status: number): string {
  const message = (body as { message?: unknown } | null)?.message;
  if (typeof message === 'string' && message) return message;
  if (Array.isArray(message) && typeof message[0] === 'string') return message[0];
  return `HTTP ${status}`;
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const key = getApiKey();
  if (!key) throw new ApiError(401, 'Enter an API key above.');
  const headers: Record<string, string> = {
    ...(init.body ? { 'content-type': 'application/json' } : {}),
    'x-api-key': key,
    ...((init.headers as Record<string, string> | undefined) ?? {}),
  };
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, { ...init, headers });
  } catch {
    throw new ApiError(0, 'The API cannot be reached.');
  }
  if (res.status === 401) throw new ApiError(401, 'The API key was rejected.');
  let body: unknown;
  let parsed = true;
  try {
    body = JSON.parse(await res.text());
  } catch {
    parsed = false;
  }
  if (!res.ok) throw new ApiError(res.status, parsed ? errorMessage(body, res.status) : `HTTP ${res.status}`);
  if (!parsed) throw new ApiError(res.status, 'The API sent an invalid response.');
  return body as T;
}
