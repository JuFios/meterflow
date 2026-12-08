import type * as dns from 'dns';
import * as net from 'net';
import { DestinationPolicy } from '../../src/webhook-destination';
import { postWebhook } from '../../src/webhook-sender';
import { Receiver, ReceiverStep, startReceiver } from './support/receiver';

const ALLOW_PRIVATE: DestinationPolicy = { allowHttp: true, allowPrivateAddresses: true };
const NO_PRIVATE: DestinationPolicy = { allowHttp: true, allowPrivateAddresses: false };
const HEADERS = { 'content-type': 'application/json' };

describe('postWebhook', () => {
  const receivers: Receiver[] = [];

  afterEach(async () => {
    for (const receiver of receivers.splice(0)) await receiver.close();
  });

  async function receiver(script?: ReceiverStep[]): Promise<Receiver> {
    const started = await startReceiver(script);
    receivers.push(started);
    return started;
  }

  function fakeResolve(answer: dns.LookupAddress[] | NodeJS.ErrnoException) {
    const calls: string[] = [];
    const resolve = ((hostname: string, _options: dns.LookupOptions, cb: (...args: unknown[]) => void) => {
      calls.push(hostname);
      if (answer instanceof Error) cb(answer);
      else cb(null, answer);
    }) as unknown as typeof dns.lookup;
    return { resolve, calls };
  }

  it('connects to the address it checked', async () => {
    const hook = await receiver();
    const { resolve, calls } = fakeResolve([{ address: '127.0.0.1', family: 4 }]);

    const result = await postWebhook(new URL(`http://hooks.test:${hook.port}/hook`), HEADERS, '{}', {
      timeoutMs: 2000,
      policy: ALLOW_PRIVATE,
      resolve,
    });

    expect(result).toEqual({ status: 200 });
    expect(hook.received).toHaveLength(1);
    expect(hook.received[0].headers.host).toBe(`hooks.test:${hook.port}`);
    expect(calls).toHaveLength(1);
  });

  it('refuses before connecting when the name resolves to a private address', async () => {
    const hook = await receiver();
    const { resolve } = fakeResolve([{ address: '127.0.0.1', family: 4 }]);

    const result = await postWebhook(new URL(`http://hooks.test:${hook.port}/hook`), HEADERS, '{}', {
      timeoutMs: 2000,
      policy: NO_PRIVATE,
      resolve,
    });

    expect(result).toEqual({ error: 'forbidden_destination' });
    expect(hook.received).toHaveLength(0);
  });

  it('refuses an IP literal without resolving it', async () => {
    const hook = await receiver();
    const { resolve, calls } = fakeResolve([{ address: '127.0.0.1', family: 4 }]);

    const result = await postWebhook(new URL(`http://127.0.0.1:${hook.port}/`), HEADERS, '{}', {
      timeoutMs: 2000,
      policy: NO_PRIVATE,
      resolve,
    });

    expect(result).toEqual({ error: 'forbidden_destination' });
    expect(hook.received).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it('returns a redirect as a status and does not follow it', async () => {
    const target = await receiver();
    const redirecting = await receiver([{ status: 302, headers: { location: target.url } }]);

    const result = await postWebhook(new URL(redirecting.url), HEADERS, '{}', {
      timeoutMs: 2000,
      policy: ALLOW_PRIVATE,
    });

    expect(result).toEqual({ status: 302 });
    expect(redirecting.received).toHaveLength(1);
    expect(target.received).toHaveLength(0);
  });

  it('a name that does not resolve is dns_failed', async () => {
    const { resolve } = fakeResolve(Object.assign(new Error('not found'), { code: 'ENOTFOUND', syscall: 'getaddrinfo' }));

    const result = await postWebhook(new URL('http://hooks.test/hook'), HEADERS, '{}', {
      timeoutMs: 2000,
      policy: ALLOW_PRIVATE,
      resolve,
    });

    expect(result).toEqual({ error: 'dns_failed' });
  });

  it('a closed port is connection_failed', async () => {
    const closed = await startReceiver();
    const { port } = closed;
    await closed.close();

    const result = await postWebhook(new URL(`http://127.0.0.1:${port}/hook`), HEADERS, '{}', {
      timeoutMs: 2000,
      policy: ALLOW_PRIVATE,
    });

    expect(result).toEqual({ error: 'connection_failed' });
  });

  // The status code of an answer is any three digits on the wire; only 100-599 are HTTP statuses.
  it.each([[999], [600], [99]])('an answer with status %i is invalid_response', async (status) => {
    const server = net.createServer((socket) => {
      socket.once('data', () => socket.end(`HTTP/1.1 ${String(status).padStart(3, '0')} Odd\r\ncontent-length: 0\r\n\r\n`));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    try {
      const result = await postWebhook(new URL(`http://127.0.0.1:${port}/hook`), HEADERS, '{}', {
        timeoutMs: 2000,
        policy: ALLOW_PRIVATE,
      });
      expect(result).toEqual({ error: 'invalid_response' });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('a receiver that does not answer is a timeout', async () => {
    const hook = await receiver([{ hold: true }]);
    const started = Date.now();

    const result = await postWebhook(new URL(hook.url), HEADERS, '{}', { timeoutMs: 300, policy: ALLOW_PRIVATE });

    expect(result).toEqual({ error: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
