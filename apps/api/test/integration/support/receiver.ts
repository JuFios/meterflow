import { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse, createServer } from 'http';
import type { AddressInfo } from 'net';

/** How the receiver answers one request. Defaults: 200 with a short body. */
export interface ReceiverStep {
  status?: number;
  headers?: Record<string, string>;
  /** Keep the request open until `releaseAll()` (then answer it with this step's status). */
  hold?: boolean;
  /** Close the connection without answering. */
  destroy?: boolean;
  delayMs?: number;
  /** Send the headers, then one byte of body every 200 ms, never finishing. */
  trickle?: boolean;
  /** Size of the response body in bytes. */
  bodyBytes?: number;
}

export interface ReceivedRequest {
  body: string;
  headers: IncomingHttpHeaders;
}

export interface Receiver {
  /** `http://127.0.0.1:<port>/hook` */
  url: string;
  port: number;
  /** Every request in arrival order, recorded before it is answered. */
  received: ReceivedRequest[];
  /** The most requests that were open at once: received and neither answered nor closed. */
  readonly maxOpen: number;
  waitFor(count: number, timeoutMs?: number): Promise<void>;
  releaseAll(): void;
  /** Stops the server and destroys open connections, held and trickling ones included. */
  close(): Promise<void>;
}

/** Errors `listen` on `::` gives where the host has no IPv6. */
const IPV6_UNAVAILABLE = new Set(['EAFNOSUPPORT', 'EADDRNOTAVAIL']);

/** Resolves once `server` listens; rejects with the error `listen` emits instead. */
function listen(server: Server, host: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

/**
 * A local webhook receiver, so delivery tests never reach the network. The n-th request is answered by the n-th
 * step of `script`; the last step repeats. `host: '::'` listens on IPv6 and IPv4 at once, so a URL naming `localhost`
 * reaches it whichever address `localhost` resolves to; where the host has no IPv6 it listens on 127.0.0.1 alone.
 */
export async function startReceiver(
  script: ReceiverStep[] = [],
  opts: { host?: '127.0.0.1' | '::' } = {},
): Promise<Receiver> {
  const received: ReceivedRequest[] = [];
  const held: Array<() => void> = [];
  const timers = new Set<NodeJS.Timeout>();
  let open = 0;
  let maxOpen = 0;

  const answer = (step: ReceiverStep, res: ServerResponse): void => {
    if (step.trickle) {
      res.writeHead(step.status ?? 200, step.headers);
      const timer = setInterval(() => {
        if (res.destroyed) clearInterval(timer);
        else res.write('.');
      }, 200);
      timers.add(timer);
      return;
    }
    res.writeHead(step.status ?? 200, step.headers);
    res.end(step.bodyBytes === undefined ? 'ok' : Buffer.alloc(step.bodyBytes, 'a'));
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const step = script.length === 0 ? {} : script[Math.min(received.length, script.length - 1)];
      received.push({ body: Buffer.concat(chunks).toString('utf8'), headers: req.headers });
      open++;
      maxOpen = Math.max(maxOpen, open);
      res.once('close', () => open--);
      if (step.destroy) {
        req.socket.destroy();
        return;
      }
      if (step.hold) {
        held.push(() => answer(step, res));
        return;
      }
      if (step.delayMs) {
        const timer = setTimeout(() => answer(step, res), step.delayMs);
        timers.add(timer);
        return;
      }
      answer(step, res);
    });
  });

  const host = opts.host ?? '127.0.0.1';
  try {
    await listen(server, host);
  } catch (err) {
    // A host without IPv6 (some container networks) refuses `::`; there 127.0.0.1 is the only loopback address
    // a client can reach.
    if (host !== '::' || !IPV6_UNAVAILABLE.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
    await listen(server, '127.0.0.1');
  }
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/hook`,
    port,
    received,
    get maxOpen() {
      return maxOpen;
    },
    async waitFor(count, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (received.length < count) {
        if (Date.now() >= deadline) throw new Error(`receiver got ${received.length} of ${count} requests`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    releaseAll() {
      for (const respond of held.splice(0)) respond();
    },
    close() {
      for (const timer of timers) clearInterval(timer);
      timers.clear();
      held.length = 0;
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
