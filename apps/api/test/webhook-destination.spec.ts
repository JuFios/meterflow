import type * as dns from 'dns';
import {
  DestinationPolicy,
  FORBIDDEN_DESTINATION,
  checkEndpointUrl,
  checkedLookup,
  isForbiddenAddress,
} from '../src/webhook-destination';

const FORBIDDEN = [
  '0.0.0.0',
  '0.255.255.255',
  '10.0.0.0',
  '10.255.255.255',
  '100.64.0.0',
  '100.127.255.255',
  '127.0.0.1',
  '169.254.169.254',
  '172.16.0.0',
  '172.31.255.255',
  '192.0.0.1',
  '192.0.2.1',
  '192.168.1.1',
  '198.18.0.0',
  '198.19.255.255',
  '198.51.100.1',
  '203.0.113.1',
  '224.0.0.1',
  '239.255.255.255',
  '240.0.0.1',
  '255.255.255.255',
  '::',
  '::1',
  '::ffff:7f00:1',
  '::ffff:8.8.8.8',
  '64:ff9b::808:808',
  '64:ff9b:1::1',
  '100::1',
  '2001::1',
  '2001:db8::1',
  '2002:7f00:1::',
  'fc00::1',
  'fdff::1',
  'fe80::1',
  'febf::1',
  'fec0::1',
  'ff02::1',
  'hooks.example.com',
  '',
];

const ALLOWED = [
  // An IPv4 address must not match the IPv6 rule for IPv4-mapped addresses.
  '8.8.8.8',
  '93.184.216.34',
  '1.0.0.0',
  '9.255.255.255',
  '11.0.0.0',
  '100.63.255.255',
  '100.128.0.0',
  '126.255.255.255',
  '128.0.0.0',
  '169.255.0.0',
  '172.15.255.255',
  '172.32.0.0',
  '192.0.1.0',
  '192.0.3.0',
  '192.167.255.255',
  '192.169.0.0',
  '198.17.255.255',
  '198.20.0.0',
  '223.255.255.255',
  '2606:4700:4700::1111',
  '2a00:1450::1',
  '2001:4860:4860::8888',
];

const INTERNAL_URLS = [
  'http://169.254.169.254/latest/meta-data/',
  'http://127.0.0.1/hook',
  'http://localhost/hook',
  'http://localhost./hook',
  'http://app.localhost/hook',
  'http://10.1.2.3/',
  'http://172.16.5.4/',
  'http://192.168.0.10/',
  'http://100.64.0.1/',
  'http://0.0.0.0/',
  'http://2130706433/',
  'http://0x7f.1/',
  'http://[::1]/',
  'http://[fd00::1]/',
  'http://[fe80::1]/',
  'http://[::ffff:127.0.0.1]/',
  'http://[2002:7f00:1::]/',
];

// IANA IPv4 and IPv6 Special-Purpose Address Registries (IPv4 updated 2026-12-08, IPv6 2025-10-09), written out
// independently of the source list: every block not marked globally reachable (False, N/A or no value) is refused.
// Blocks marked globally reachable are anycast and protocol services, never a webhook receiver; the ones inside a
// refused block are refused with it, 64:ff9b::/96 is refused because it reaches IPv4 through a translator, and the
// rest (AS112 and AMT) stay allowed.
const REGISTRY_NOT_GLOBAL: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['240.0.0.0', 4],
  ['::1', 128],
  ['::', 128],
  ['::ffff:0:0', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['100:0:0:1::', 64],
  ['2001::', 23],
  ['2001::', 32],
  ['2001:2::', 48],
  ['2001:10::', 28],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['5f00::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
];

// Outside the special-purpose registries: multicast, the deprecated site-local block, the NAT64 well-known prefix and
// the two IPv6 forms that carry an IPv4 address in their last 32 bits (IPv4-compatible and IPv4-translated).
const OTHER_REFUSED: [string, number][] = [
  ['224.0.0.0', 4],
  ['ff00::', 8],
  ['fec0::', 10],
  ['64:ff9b::', 96],
  ['::', 96],
  ['::ffff:0:0:0', 96],
];

const REGISTRY_GLOBAL_ALLOWED = ['192.31.196.1', '192.52.193.1', '192.175.48.1', '2620:4f:8000::1'];

function v4ToInt(address: string): number {
  return address.split('.').reduce((n, part) => n * 256 + Number(part), 0);
}

function intToV4(n: number): string {
  return [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join('.');
}

function v6ToBigInt(address: string): bigint {
  const [head, tail] = address.includes('::') ? address.split('::') : [address, undefined];
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return groups.reduce((n, group) => (n << 16n) + BigInt(parseInt(group, 16)), 0n);
}

function bigIntToV6(n: bigint): string {
  const groups: string[] = [];
  for (let i = 7; i >= 0; i--) groups.push(((n >> BigInt(i * 16)) & 0xffffn).toString(16));
  return groups.join(':');
}

/** The first and the last address of a block. */
function bounds([network, prefix]: [string, number]): [string, string] {
  if (network.includes(':')) {
    const size = 1n << BigInt(128 - prefix);
    const first = (v6ToBigInt(network) / size) * size;
    return [bigIntToV6(first), bigIntToV6(first + size - 1n)];
  }
  const size = 2 ** (32 - prefix);
  const first = Math.floor(v4ToInt(network) / size) * size;
  return [intToV4(first), intToV4(first + size - 1)];
}

/** Every IPv6 form that carries `v4`: a host or relay that translates may forward it to that IPv4 address. */
function embeddings(v4: string): string[] {
  const n = v4ToInt(v4);
  const high = Math.floor(n / 65536).toString(16);
  const low = (n % 65536).toString(16);
  return [
    `::ffff:${v4}`, // IPv4-mapped
    `::ffff:0:${v4}`, // IPv4-translated
    `::${v4}`, // IPv4-compatible
    `64:ff9b::${v4}`, // NAT64
    `64:ff9b:1::${v4}`, // local-use NAT64
    `2002:${high}:${low}::1`, // 6to4
    `2001:0:4136:e378:8000:63bf:${high}:${low}`, // Teredo
  ];
}

describe('isForbiddenAddress against the address registries', () => {
  it.each([...REGISTRY_NOT_GLOBAL, ...OTHER_REFUSED])('refuses all of %s/%i', (network, prefix) => {
    const [first, last] = bounds([network, prefix]);
    expect([first, last].filter((address) => !isForbiddenAddress(address))).toEqual([]);
  });

  const refusedV4 = [...REGISTRY_NOT_GLOBAL, ...OTHER_REFUSED].filter(([network]) => !network.includes(':'));
  it.each(refusedV4)('refuses every IPv6 form of the bounds of %s/%i', (network, prefix) => {
    const addresses = bounds([network, prefix]).flatMap(embeddings);
    expect(addresses.filter((address) => !isForbiddenAddress(address))).toEqual([]);
  });

  // Translators are outside our control: an embedded public address is refused too, the plain one is allowed.
  it('refuses every IPv6 form of a public IPv4 address and allows the address itself', () => {
    expect(embeddings('93.184.216.34').filter((address) => !isForbiddenAddress(address))).toEqual([]);
    expect(isForbiddenAddress('93.184.216.34')).toBe(false);
  });

  it.each(REGISTRY_GLOBAL_ALLOWED)('allows the globally reachable service address %s', (address) => {
    expect(isForbiddenAddress(address)).toBe(false);
  });
});

describe('isForbiddenAddress', () => {
  it.each(FORBIDDEN)('forbids %j', (address) => {
    expect(isForbiddenAddress(address)).toBe(true);
  });

  it.each(ALLOWED)('allows %s', (address) => {
    expect(isForbiddenAddress(address)).toBe(false);
  });
});

describe('checkEndpointUrl', () => {
  const noInternal: DestinationPolicy = { allowHttp: true, allowPrivateAddresses: false };
  const anything: DestinationPolicy = { allowHttp: true, allowPrivateAddresses: true };
  const strict: DestinationPolicy = { allowHttp: false, allowPrivateAddresses: false };

  it.each(INTERNAL_URLS)('refuses %s unless private addresses are allowed', (url) => {
    expect(checkEndpointUrl(url, noInternal).ok).toBe(false);
    expect(checkEndpointUrl(url, anything).ok).toBe(true);
  });

  it.each([
    'http://hooks.example.com/x',
    'ftp://hooks.example.com/x',
    'https://user:pass@hooks.example.com/x',
    'https://user@hooks.example.com/x',
    'not a url',
    'https://' + 'a'.repeat(2050),
    '',
    123,
    undefined,
  ])('refuses %j under the strict policy without repeating it', (raw) => {
    const check = checkEndpointUrl(raw, strict);
    expect(check.ok).toBe(false);
    if (!check.ok && typeof raw === 'string' && raw !== '') expect(check.reason).not.toContain(raw);
  });

  it('does not repeat an internal URL in the reason', () => {
    const check = checkEndpointUrl('http://169.254.169.254/latest/meta-data/', noInternal);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).not.toContain('169.254.169.254');
  });

  it('accepts a public https URL with a port', () => {
    expect(checkEndpointUrl('https://hooks.example.com:8443/x', strict).ok).toBe(true);
  });

  it('returns the URL in its normal form', () => {
    const check = checkEndpointUrl('HTTPS://Hooks.Example.com/x', strict);
    expect(check.ok).toBe(true);
    if (check.ok) expect(check.url.href).toBe('https://hooks.example.com/x');
  });
});

describe('checkedLookup', () => {
  type Answer = dns.LookupAddress[] | Error;

  function fakeResolve(answer: Answer) {
    const calls: Array<{ hostname: string; options: dns.LookupOptions }> = [];
    const resolve = ((hostname: string, options: dns.LookupOptions, cb: (...args: unknown[]) => void) => {
      calls.push({ hostname, options });
      if (answer instanceof Error) cb(answer);
      else cb(null, answer);
    }) as unknown as typeof dns.lookup;
    return { resolve, calls };
  }

  function run(
    policy: DestinationPolicy,
    answer: Answer,
    options: dns.LookupOptions,
  ): Promise<{ err: NodeJS.ErrnoException | null; address: unknown; family: unknown; asked: dns.LookupOptions }> {
    const { resolve, calls } = fakeResolve(answer);
    return new Promise((done) => {
      checkedLookup(policy, resolve)('hooks.test', options, (err, address, family) =>
        done({ err, address, family, asked: calls[0].options }),
      );
    });
  }

  const noInternal: DestinationPolicy = { allowHttp: true, allowPrivateAddresses: false };
  const PUBLIC = { address: '93.184.216.34', family: 4 };
  const PRIVATE = { address: '10.0.0.5', family: 4 };

  it('passes a public address on, as a list when all addresses are asked for', async () => {
    const r = await run(noInternal, [PUBLIC], { all: true });
    expect(r.err).toBeNull();
    expect(r.address).toEqual([PUBLIC]);
    expect(r.asked.all).toBe(true);
  });

  it('passes a public address on, as address and family otherwise', async () => {
    const r = await run(noInternal, [PUBLIC], {});
    expect(r.err).toBeNull();
    expect(r.address).toBe('93.184.216.34');
    expect(r.family).toBe(4);
    expect(r.asked.all).toBe(true);
  });

  it('refuses a name that resolves to a private address', async () => {
    const r = await run(noInternal, [PRIVATE], { all: true });
    expect(r.err?.code).toBe(FORBIDDEN_DESTINATION);
  });

  it('refuses a name when any of its addresses is private', async () => {
    const r = await run(noInternal, [PUBLIC, PRIVATE], { all: true });
    expect(r.err?.code).toBe(FORBIDDEN_DESTINATION);
  });

  it('fails with ENOTFOUND when the name has no address', async () => {
    const r = await run(noInternal, [], { all: true });
    expect(r.err?.code).toBe('ENOTFOUND');
  });

  it('passes a resolver error on unchanged', async () => {
    const failure = Object.assign(new Error('boom'), { code: 'ESERVFAIL' });
    const r = await run(noInternal, failure, { all: true });
    expect(r.err).toBe(failure);
  });

  it('accepts a private address when private addresses are allowed', async () => {
    const r = await run({ allowHttp: true, allowPrivateAddresses: true }, [PRIVATE], { all: true });
    expect(r.err).toBeNull();
    expect(r.address).toEqual([PRIVATE]);
  });
});
