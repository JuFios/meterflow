import * as dns from 'dns';
import * as http from 'http';
import * as https from 'https';
import { isIP } from 'net';
import { DestinationPolicy, FORBIDDEN_DESTINATION, bareHost, checkedLookup, isForbiddenAddress } from './webhook-destination';

export type DeliveryError = 'timeout' | 'connection_failed' | 'dns_failed' | 'forbidden_destination' | 'invalid_response';

export type SendResult = { status: number } | { error: DeliveryError };

export interface SendOptions {
  /** Deadline from the start of the request until the status line and headers of the answer arrived. */
  timeoutMs: number;
  policy: DestinationPolicy;
  /** Name resolution, replaceable in tests. */
  resolve?: typeof dns.lookup;
}

/**
 * POSTs one webhook. The destination is checked against the policy on the address actually connected to: an IP
 * literal before connecting, a name in the connection's own lookup. Redirects are not followed – a 3xx is a status
 * like any other non-2xx – because the target of a redirect was never checked. The body of the answer is not read:
 * the status decides. Error details are reduced to a code; they may name internal hosts.
 */
export function postWebhook(url: URL, headers: Record<string, string>, body: string, opts: SendOptions): Promise<SendResult> {
  const host = bareHost(url);
  if (!opts.policy.allowPrivateAddresses && isIP(host) !== 0 && isForbiddenAddress(host)) {
    return Promise.resolve({ error: 'forbidden_destination' });
  }
  const request = url.protocol === 'https:' ? https.request : http.request;
  return new Promise<SendResult>((resolve) => {
    let settled = false;
    const finish = (result: SendResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(result);
    };
    const req = request(
      url,
      {
        method: 'POST',
        headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
        lookup: checkedLookup(opts.policy, opts.resolve),
        agent: false,
      },
      (res) => {
        // The status line carries any three digits; anything outside 100-599 is not an HTTP status.
        const status = res.statusCode;
        finish(status !== undefined && status >= 100 && status <= 599 ? { status } : { error: 'invalid_response' });
        res.destroy();
      },
    );
    const deadline = setTimeout(() => {
      finish({ error: 'timeout' });
      req.destroy();
    }, opts.timeoutMs);
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === FORBIDDEN_DESTINATION) finish({ error: 'forbidden_destination' });
      else if (err.syscall === 'getaddrinfo' || err.syscall === 'queryA' || err.syscall === 'queryAaaa') {
        finish({ error: 'dns_failed' });
      } else finish({ error: 'connection_failed' });
    });
    req.end(body);
  });
}
