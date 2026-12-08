import * as dns from 'dns';
import { BlockList, LookupFunction, isIP } from 'net';

/** Which webhook destinations are allowed. Both are off in production; development may turn them on. */
export interface DestinationPolicy {
  /** Plain `http:` URLs, besides `https:`. */
  allowHttp: boolean;
  /** Loopback, private, link-local and other non-public addresses, `localhost` included. */
  allowPrivateAddresses: boolean;
}

/** Injection token of the destination policy. */
export const WEBHOOK_DESTINATION_POLICY = Symbol('WEBHOOK_DESTINATION_POLICY');

export const MAX_URL_LENGTH = 2048;

/** The error code a lookup fails with when a name resolves to a forbidden address. */
export const FORBIDDEN_DESTINATION = 'FORBIDDEN_DESTINATION';

// Addresses that are not on the public internet, or that lead to one that may not be (IPv4 embedded in IPv6): every
// block of the IANA special-purpose registries that is not globally reachable, multicast, and every IPv6 form that
// carries an IPv4 address. The tests check the list against the registries written out on their own. The
// families are kept in separate lists: a BlockList matches an IPv4 address against IPv6 rules too (as its
// IPv4-mapped form), so the rule for mapped addresses would otherwise forbid every IPv4 address.
const FORBIDDEN_V4 = new BlockList();
const FORBIDDEN_V6 = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], // "this" network; 0.0.0.0 reaches the local host
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata services
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // deprecated 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
] as const) {
  FORBIDDEN_V4.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 96], // unspecified, loopback and IPv4-compatible addresses
  ['::ffff:0:0', 96], // IPv4-mapped
  ['::ffff:0:0:0', 96], // IPv4-translated
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard
  ['100:0:0:1::', 64], // dummy prefix
  ['2001::', 23], // IETF protocol assignments: Teredo, benchmarking, ORCHID, anycast services
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4
  ['3fff::', 20], // documentation
  ['5f00::', 16], // segment routing (SRv6) SIDs
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
] as const) {
  FORBIDDEN_V6.addSubnet(network, prefix, 'ipv6');
}

/** True for an address a webhook may not be sent to; anything that is not an IP address counts as forbidden. */
export function isForbiddenAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  return family === 4 ? FORBIDDEN_V4.check(address, 'ipv4') : FORBIDDEN_V6.check(address, 'ipv6');
}

/** The host of a URL as an address or a name: brackets of an IPv6 literal and a trailing dot removed. */
export function bareHost(url: URL): string {
  const host = url.hostname;
  if (host.startsWith('[') && host.endsWith(']')) return host.slice(1, -1);
  return host.replace(/\.+$/, '');
}

function isLocalName(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost');
}

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

/**
 * Checks an endpoint URL before it is stored. The reason is shown to the client and never repeats the URL. A name is
 * not resolved here: what it resolves to can change, so the address is checked again on every connection
 * (`checkedLookup`).
 */
export function checkEndpointUrl(raw: unknown, policy: DestinationPolicy): UrlCheck {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL_LENGTH) {
    return { ok: false, reason: `url must be a string of at most ${MAX_URL_LENGTH} characters` };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'url must be an absolute URL' };
  }
  const schemes = policy.allowHttp ? ['https:', 'http:'] : ['https:'];
  if (!schemes.includes(url.protocol)) {
    return { ok: false, reason: policy.allowHttp ? 'url must use https or http' : 'url must use https' };
  }
  if (url.username !== '' || url.password !== '') return { ok: false, reason: 'url must not contain credentials' };
  const host = bareHost(url);
  if (host === '') return { ok: false, reason: 'url must name a host' };
  if (!policy.allowPrivateAddresses && (isLocalName(host) || (isIP(host) !== 0 && isForbiddenAddress(host)))) {
    return { ok: false, reason: 'url must not point to a local or private address' };
  }
  return { ok: true, url };
}

/**
 * A `lookup` for `http.request` that resolves every address of the name and refuses the connection when any of them
 * is forbidden, so the address the socket connects to is the one that was checked (no second resolution an attacker's
 * DNS could answer differently). Node does not call `lookup` for an IP literal; the caller checks those itself.
 */
export function checkedLookup(policy: DestinationPolicy, resolve: typeof dns.lookup = dns.lookup): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) {
        callback(err, '', 0);
        return;
      }
      const list = addresses as unknown as dns.LookupAddress[];
      if (list.length === 0) {
        callback(Object.assign(new Error('no address'), { code: 'ENOTFOUND', syscall: 'getaddrinfo' }), '', 0);
        return;
      }
      if (!policy.allowPrivateAddresses && list.some((a) => isForbiddenAddress(a.address))) {
        callback(Object.assign(new Error('destination is not allowed'), { code: FORBIDDEN_DESTINATION }), '', 0);
        return;
      }
      if (options.all) callback(null, list);
      else callback(null, list[0].address, list[0].family);
    });
  };
}
