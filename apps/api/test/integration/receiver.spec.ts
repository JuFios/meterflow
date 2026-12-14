import { Server } from 'net';
import { Receiver, startReceiver } from './support/receiver';

/**
 * Makes `listen` fail with `code` for the hosts `fails` picks; every other call listens as usual. Returns the hosts
 * `listen` is called with, in order.
 */
function failListen(code: string, fails: (host: unknown) => boolean): unknown[] {
  const hosts: unknown[] = [];
  const listen = Server.prototype.listen as (this: Server, ...args: unknown[]) => Server;
  jest.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
    hosts.push(args[1]);
    if (!fails(args[1])) return listen.apply(this, args);
    process.nextTick(() => this.emit('error', Object.assign(new Error(`listen ${code}`), { code })));
    return this;
  });
  return hosts;
}

describe('webhook test receiver', () => {
  const receivers: Receiver[] = [];

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const receiver of receivers.splice(0)) await receiver.close();
  });

  it('fails instead of waiting forever when the server cannot listen', async () => {
    failListen('EACCES', () => true);

    await expect(startReceiver()).rejects.toMatchObject({ code: 'EACCES' });
  }, 2000);

  it.each(['EAFNOSUPPORT', 'EADDRNOTAVAIL'])(
    'listens on IPv4 alone where the host has no IPv6 (%s)',
    async (code) => {
      const hosts = failListen(code, (host) => host === '::');

      const hook = await startReceiver([{ status: 204 }], { host: '::' });
      receivers.push(hook);
      const res = await fetch(hook.url, { method: 'POST', body: 'ping' });

      expect(hosts).toEqual(['::', '127.0.0.1']);
      expect(res.status).toBe(204);
      expect(hook.received.map((r) => r.body)).toEqual(['ping']);
    },
    2000,
  );

  it('does not hide an IPv6 failure that is not about IPv6 being unavailable', async () => {
    failListen('EACCES', (host) => host === '::');

    await expect(startReceiver([], { host: '::' })).rejects.toMatchObject({ code: 'EACCES' });
  }, 2000);
});
