/** @jest-environment node */
import { NextRequest } from 'next/server';
import { buildCsp, newNonce, originOf } from '../app/lib/csp';
import { middleware } from '../middleware';
import * as layout from '../app/layout';

const directives = (csp: string) => new Map(csp.split('; ').map((d) => [d.split(' ')[0], d.split(' ').slice(1)]));

describe('content security policy', () => {
  it('allows scripts only with the nonce and connections only to this site and the API', () => {
    const csp = directives(buildCsp({ nonce: 'abc', apiOrigin: 'https://api.example.com', dev: false }));
    expect(csp.get('default-src')).toEqual(["'self'"]);
    expect(csp.get('script-src')).toEqual(["'self'", "'nonce-abc'", "'strict-dynamic'"]);
    expect(csp.get('connect-src')).toEqual(["'self'", 'https://api.example.com']);
    expect(csp.get('object-src')).toEqual(["'none'"]);
    expect(csp.get('base-uri')).toEqual(["'none'"]);
    expect(csp.get('form-action')).toEqual(["'self'"]);
    expect(csp.get('frame-ancestors')).toEqual(["'none'"]);
    expect(csp.get('img-src')).toEqual(["'self'", 'data:']);
  });

  it('never allows inline scripts, and evaluated code only in development', () => {
    const prod = buildCsp({ nonce: 'abc', apiOrigin: 'http://localhost:3001', dev: false });
    const dev = buildCsp({ nonce: 'abc', apiOrigin: 'http://localhost:3001', dev: true });
    expect(directives(prod).get('script-src')).not.toContain("'unsafe-eval'");
    expect(directives(dev).get('script-src')).toContain("'unsafe-eval'");
    for (const csp of [prod, dev]) expect(directives(csp).get('script-src')).not.toContain("'unsafe-inline'");
  });

  it('reduces the API URL to its origin and refuses anything but http(s)', () => {
    expect(originOf('https://api.example.com/v1/')).toBe('https://api.example.com');
    expect(originOf('http://localhost:3001')).toBe('http://localhost:3001');
    expect(() => originOf('not a url')).toThrow();
    expect(() => originOf('javascript:alert(1)')).toThrow('http or https');
    expect(() => originOf('data:text/html,x')).toThrow('http or https');
  });

  it('makes a new 16-byte nonce every time', () => {
    const nonces = new Set(Array.from({ length: 100 }, newNonce));
    expect(nonces.size).toBe(100);
    for (const n of nonces) expect(Uint8Array.from(atob(n), (c) => c.charCodeAt(0))).toHaveLength(16);
  });

  it('sends the policy on the response and the same nonce to the page renderer', () => {
    const response = middleware(new NextRequest('http://localhost:3000/invoices'));
    const csp = response.headers.get('content-security-policy') ?? '';
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeDefined();
    expect(response.headers.get('x-middleware-request-x-nonce')).toBe(nonce);
    expect(response.headers.get('x-middleware-request-content-security-policy')).toBe(csp);
    expect(directives(csp).get('connect-src')).toEqual(["'self'", 'http://localhost:3001']);

    const again = middleware(new NextRequest('http://localhost:3000/invoices'));
    expect(again.headers.get('content-security-policy')).not.toBe(csp);
  });

  it('renders every page per request, so that Next can put the nonce on its scripts', () => {
    expect(layout.dynamic).toBe('force-dynamic');
  });
});
