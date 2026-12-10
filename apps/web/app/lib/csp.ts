/**
 * The dashboard's Content-Security-Policy, sent by `middleware.ts` with a new nonce on every page. It is the second
 * line against injected script after rendering tenant data as text only: a script without the nonce does not run,
 * so it can neither read the API key from this tab nor send it anywhere but this site and the API.
 */
export interface CspOptions {
  /** Base64 of 16 random bytes, new for every response. */
  nonce: string;
  /** The API's origin (`scheme://host[:port]`), the only other place pages may connect to. */
  apiOrigin: string;
  /** `next dev` evaluates code for hot reloading, which needs `'unsafe-eval'`; a production build does not. */
  dev: boolean;
}

export function buildCsp({ nonce, apiOrigin, dev }: CspOptions): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`,
    // React writes `style` attributes; styles cannot run code, so inline styles stay allowed.
    "style-src 'self' 'unsafe-inline'",
    `connect-src 'self' ${apiOrigin}`,
    "img-src 'self' data:",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** The origin of the configured API URL. Anything but an http(s) URL is a configuration error, never a wildcard. */
export function originOf(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`NEXT_PUBLIC_API_URL must be an http or https URL, got ${parsed.protocol}`);
  }
  return parsed.origin;
}

/** A fresh nonce: base64 of 16 random bytes. Web Crypto only, as middleware runs where `Buffer` does not exist. */
export function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}
