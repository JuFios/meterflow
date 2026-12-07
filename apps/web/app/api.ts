export const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const key = localStorage.getItem('mf_key') ?? '';
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', 'x-api-key': key, ...(init.headers ?? {}) },
  });
  return res.json() as Promise<T>;
}

export const money = (cents: number | string) => '$' + (Number(cents) / 100).toFixed(2);
