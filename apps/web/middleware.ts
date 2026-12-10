import { NextResponse, type NextRequest } from 'next/server';
import { API } from './app/api';
import { buildCsp, newNonce, originOf } from './app/lib/csp';

// Read once, when the middleware loads: a malformed API URL makes every page fail instead of weakening the policy.
const API_ORIGIN = originOf(API);

/**
 * Sends the Content-Security-Policy with a new nonce on every page. The policy also goes on the request, where Next
 * reads the nonce and puts it on its own scripts; that needs pages rendered per request (`dynamic` in the layout).
 */
export function middleware(request: NextRequest) {
  const nonce = newNonce();
  const csp = buildCsp({ nonce, apiOrigin: API_ORIGIN, dev: process.env.NODE_ENV === 'development' });
  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  headers.set('content-security-policy', csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('content-security-policy', csp);
  return response;
}

export const config = {
  matcher: [
    {
      source: '/((?!_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
