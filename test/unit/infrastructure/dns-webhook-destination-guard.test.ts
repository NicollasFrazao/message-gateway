import { describe, expect, it } from 'vitest';
import {
  DnsWebhookDestinationGuard,
  type HostLookup,
} from '../../../src/infrastructure/dns-webhook-destination-guard.js';

const HOST = 'hooks.example.com';
const URL_OF_HOST = `https://${HOST}/events`;
const PUBLIC_IPV4 = '93.184.215.14';
const PUBLIC_IPV6 = '2606:2800:21f:cb07:6820:80da:af6b:8b2c';

/** A lookup that answers `addresses` for every name, and records the names it was asked. */
function answering(addresses: readonly string[]): HostLookup & { readonly asked: string[] } {
  const asked: string[] = [];

  const lookup = (hostname: string): Promise<readonly string[]> => {
    asked.push(hostname);

    return Promise.resolve(addresses);
  };

  return Object.assign(
    lookup,
    { asked },
  );
}

/** A guard over a lookup that answers `addresses`. */
function guardResolving(
  addresses: readonly string[],
  allowLocalhostLoopback = false,
): DnsWebhookDestinationGuard {
  return new DnsWebhookDestinationGuard({
    allowLocalhostLoopback,
    lookup: answering(addresses),
  });
}

/** One address of every blocked range, by the range's name. */
const BLOCKED_IPV4: readonly (readonly [string, string])[] = [
  [
    'this network',
    '0.0.0.0',
  ],
  [
    'this network, last',
    '0.255.255.255',
  ],
  [
    'private 10/8',
    '10.0.0.1',
  ],
  [
    'private 10/8, last',
    '10.255.255.255',
  ],
  [
    'CGNAT',
    '100.64.0.1',
  ],
  [
    'CGNAT, last',
    '100.127.255.255',
  ],
  [
    'loopback',
    '127.0.0.1',
  ],
  [
    'loopback, other',
    '127.255.0.9',
  ],
  [
    'link-local',
    '169.254.169.254',
  ],
  [
    'private 172.16/12',
    '172.16.0.1',
  ],
  [
    'private 172.16/12, last',
    '172.31.255.255',
  ],
  [
    'protocol assignments',
    '192.0.0.8',
  ],
  [
    'TEST-NET-1',
    '192.0.2.1',
  ],
  [
    'private 192.168/16',
    '192.168.1.1',
  ],
  [
    'benchmarking',
    '198.18.0.1',
  ],
  [
    'benchmarking, last',
    '198.19.255.255',
  ],
  [
    'TEST-NET-2',
    '198.51.100.7',
  ],
  [
    'TEST-NET-3',
    '203.0.113.7',
  ],
  [
    'multicast',
    '224.0.0.1',
  ],
  [
    'multicast, last',
    '239.255.255.255',
  ],
  [
    'reserved',
    '240.0.0.1',
  ],
  [
    'broadcast',
    '255.255.255.255',
  ],
];

const BLOCKED_IPV6: readonly (readonly [string, string])[] = [
  [
    'unspecified',
    '::',
  ],
  [
    'loopback',
    '::1',
  ],
  [
    'loopback, long form',
    '0:0:0:0:0:0:0:1',
  ],
  [
    'IPv4-compatible',
    '::7f00:1',
  ],
  [
    'NAT64 of 10.0.0.1',
    '64:ff9b::a00:1',
  ],
  [
    'NAT64, last',
    '64:ff9b::ffff:ffff',
  ],
  [
    'discard-only',
    '100::1',
  ],
  [
    'Teredo',
    '2001:0:4136:e378:8000:63bf:3fff:fdd2',
  ],
  [
    'protocol assignments, last',
    '2001:1ff:ffff::1',
  ],
  [
    'documentation',
    '2001:db8::1',
  ],
  [
    '6to4 of 10.0.0.1',
    '2002:a00:1::',
  ],
  [
    '6to4, last',
    '2002:ffff:ffff::1',
  ],
  [
    'unique local fc',
    'fc00::1',
  ],
  [
    'unique local fd',
    'fd12:3456:789a::1',
  ],
  [
    'link-local',
    'fe80::1',
  ],
  [
    'link-local, last',
    'febf:ffff::1',
  ],
  [
    'site-local',
    'fec0::1',
  ],
  [
    'multicast',
    'ff02::1',
  ],
];

describe('DnsWebhookDestinationGuard', () => {
  describe('address literals, checked without a lookup', () => {
    it.each(BLOCKED_IPV4)('blocks IPv4 %s (%s)', async (
      _name,
      address,
    ) => {
      const lookup = answering([PUBLIC_IPV4]);

      const guard = new DnsWebhookDestinationGuard({
        allowLocalhostLoopback: false,
        lookup,
      });

      await expect(guard.check(`https://${address}/events`)).resolves.toBe('blocked');
      expect(lookup.asked).toEqual([]);
    });

    it.each(BLOCKED_IPV6)('blocks IPv6 %s (%s)', async (
      _name,
      address,
    ) => {
      await expect(guardResolving([PUBLIC_IPV4]).check(`https://[${address}]/events`)).resolves.toBe('blocked');
    });

    it.each(BLOCKED_IPV4)('blocks IPv4 %s mapped into IPv6 (::ffff:%s)', async (
      _name,
      address,
    ) => {
      await expect(guardResolving([PUBLIC_IPV4]).check(`https://[::ffff:${address}]/events`)).resolves.toBe('blocked');
    });

    it.each([
      [
        'dotted',
        `https://[::ffff:${PUBLIC_IPV4}]/`,
      ],
      [
        'hexadecimal',
        'https://[::ffff:5db8:d70e]/',
      ],
      [
        'long form',
        'https://[0:0:0:0:0:ffff:5db8:d70e]/',
      ],
    ])('allows a public IPv4 address mapped into IPv6, %s', async (
      _name,
      url,
    ) => {
      await expect(guardResolving([]).check(url)).resolves.toBe('allowed');
    });

    it.each([
      [
        'shorthand',
        'https://127.1/',
      ],
      [
        'hexadecimal',
        'https://0x7f000001/',
      ],
      [
        'mapped hexadecimal',
        'https://[::ffff:7f00:1]/',
      ],
    ])('blocks loopback written %s', async (
      _name,
      url,
    ) => {
      await expect(guardResolving([]).check(url)).resolves.toBe('blocked');
    });

    it('allows a public IPv4 address', async () => {
      await expect(guardResolving([]).check(`https://${PUBLIC_IPV4}/`)).resolves.toBe('allowed');
    });

    it('allows a public IPv6 address', async () => {
      await expect(guardResolving([]).check(`https://[${PUBLIC_IPV6}]/`)).resolves.toBe('allowed');
    });

    it('does not extend the localhost exception to a loopback literal', async () => {
      await expect(guardResolving(
        [],
        true,
      ).check('http://127.0.0.1:3000/')).resolves.toBe('blocked');
    });
  });

  describe('host names, resolved by the lookup', () => {
    it('asks the lookup for the host of the url', async () => {
      const lookup = answering([PUBLIC_IPV4]);

      const guard = new DnsWebhookDestinationGuard({
        allowLocalhostLoopback: false,
        lookup,
      });

      await guard.check(URL_OF_HOST);

      expect(lookup.asked).toEqual([HOST]);
    });

    it('allows a name whose every address is public', async () => {
      await expect(guardResolving([
        PUBLIC_IPV4,
        PUBLIC_IPV6,
      ]).check(URL_OF_HOST)).resolves.toBe('allowed');
    });

    it.each([
      ...BLOCKED_IPV4,
      ...BLOCKED_IPV6,
    ])('blocks a name that resolves to %s (%s)', async (
      _name,
      address,
    ) => {
      await expect(guardResolving([address]).check(URL_OF_HOST)).resolves.toBe('blocked');
    });

    it.each(BLOCKED_IPV4)('blocks a name that resolves to %s mapped into IPv6', async (
      _name,
      address,
    ) => {
      await expect(guardResolving([`::ffff:${address}`]).check(URL_OF_HOST)).resolves.toBe('blocked');
    });

    it('blocks a name when any one of several addresses is in the list', async () => {
      await expect(guardResolving([
        PUBLIC_IPV4,
        PUBLIC_IPV6,
        '10.1.2.3',
      ]).check(URL_OF_HOST)).resolves.toBe('blocked');
    });

    it('blocks a name that resolves to something that is not an address', async () => {
      await expect(guardResolving(['not-an-address']).check(URL_OF_HOST)).resolves.toBe('blocked');
    });

    it('answers unresolvable when the lookup fails', async () => {
      const guard = new DnsWebhookDestinationGuard({
        allowLocalhostLoopback: false,
        lookup: () => Promise.reject(Object.assign(
          new Error('getaddrinfo ENOTFOUND hooks.example.com'),
          { code: 'ENOTFOUND' },
        )),
      });

      await expect(guard.check(URL_OF_HOST)).resolves.toBe('unresolvable');
    });

    it('answers unresolvable when the lookup answers no address', async () => {
      await expect(guardResolving([]).check(URL_OF_HOST)).resolves.toBe('unresolvable');
    });

    it('answers unresolvable for a url that does not parse', async () => {
      await expect(guardResolving([PUBLIC_IPV4]).check('not a url')).resolves.toBe('unresolvable');
    });
  });

  describe('the localhost exception', () => {
    it.each([
      [
        'IPv4',
        ['127.0.0.1'],
      ],
      [
        'IPv6',
        ['::1'],
      ],
      [
        'both',
        [
          '127.0.0.1',
          '::1',
        ],
      ],
      [
        'mapped',
        ['::ffff:127.0.0.1'],
      ],
    ])('allows localhost resolving to loopback (%s) when it is on', async (
      _name,
      addresses,
    ) => {
      await expect(guardResolving(
        addresses,
        true,
      ).check('http://localhost:3000/events')).resolves.toBe('allowed');
    });

    it('blocks localhost resolving to loopback when it is off', async () => {
      await expect(guardResolving(
        [
          '127.0.0.1',
          '::1',
        ],
        false,
      ).check('http://localhost:3000/events')).resolves.toBe('blocked');
    });

    it('blocks localhost when one of its addresses is not loopback, even when it is on', async () => {
      await expect(guardResolving(
        [
          '127.0.0.1',
          '10.0.0.5',
        ],
        true,
      ).check('http://localhost:3000/events')).resolves.toBe('blocked');
    });

    it('does not extend to another name resolving to loopback', async () => {
      await expect(guardResolving(
        ['127.0.0.1'],
        true,
      ).check('https://localhost.example.com/events')).resolves.toBe('blocked');
    });

    it('answers unresolvable for localhost resolving to nothing, even when it is on', async () => {
      await expect(guardResolving(
        [],
        true,
      ).check('http://localhost:3000/events')).resolves.toBe('unresolvable');
    });
  });

  it('resolves names with the system resolver when no lookup is given', async () => {
    const guard = new DnsWebhookDestinationGuard({ allowLocalhostLoopback: false });

    await expect(guard.check('http://localhost:3000/events')).resolves.toBe('blocked');
  });
});
