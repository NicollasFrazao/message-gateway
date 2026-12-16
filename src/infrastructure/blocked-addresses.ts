import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/** An address family as `net.BlockList` names it. */
type AddressFamily = 'ipv4' | 'ipv6';

/** "This network" (RFC 791): `0.0.0.0` reaches the local host on most systems. */
const IPV4_THIS_NETWORK = '0.0.0.0/8';

/** Private-use (RFC 1918). */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a range the guard blocks, not an address it connects to.
const IPV4_PRIVATE_10 = '10.0.0.0/8';

/** Shared address space of carrier-grade NAT (RFC 6598). */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a range the guard blocks, not an address it connects to.
const IPV4_CGNAT = '100.64.0.0/10';

/** Loopback (RFC 1122). */
const IPV4_LOOPBACK = '127.0.0.0/8';

/** Link-local (RFC 3927), the home of cloud metadata endpoints such as `169.254.169.254`. */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a range the guard blocks, not an address it connects to.
const IPV4_LINK_LOCAL = '169.254.0.0/16';

/** Private-use (RFC 1918). */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a range the guard blocks, not an address it connects to.
const IPV4_PRIVATE_172 = '172.16.0.0/12';

/** IETF protocol assignments (RFC 6890). */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a range the guard blocks, not an address it connects to.
const IPV4_PROTOCOL_ASSIGNMENTS = '192.0.0.0/24';

/** Documentation, TEST-NET-1 (RFC 5737). */
const IPV4_DOCUMENTATION_1 = '192.0.2.0/24';

/** Private-use (RFC 1918). */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a range the guard blocks, not an address it connects to.
const IPV4_PRIVATE_192 = '192.168.0.0/16';

/** Benchmarking (RFC 2544). */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a range the guard blocks, not an address it connects to.
const IPV4_BENCHMARKING = '198.18.0.0/15';

/** Documentation, TEST-NET-2 (RFC 5737). */
const IPV4_DOCUMENTATION_2 = '198.51.100.0/24';

/** Documentation, TEST-NET-3 (RFC 5737). */
const IPV4_DOCUMENTATION_3 = '203.0.113.0/24';

/** Multicast (RFC 5771). */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a range the guard blocks, not an address it connects to.
const IPV4_MULTICAST = '224.0.0.0/4';

/** Reserved for future use (RFC 1112), with the limited broadcast `255.255.255.255` at its end. */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a range the guard blocks, not an address it connects to.
const IPV4_RESERVED = '240.0.0.0/4';

/** The unspecified address (RFC 4291), which reaches the local host on most systems. */
const IPV6_UNSPECIFIED = '::/128';

/** Loopback (RFC 4291). */
const IPV6_LOOPBACK = '::1/128';

/** IPv4-compatible addresses (RFC 4291, deprecated), an IPv4 address in another wrapping. */
const IPV6_IPV4_COMPATIBLE = '::/96';

/** NAT64 well-known prefix (RFC 6052), an IPv4 address in its last 32 bits that a NAT64 gateway reaches. */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a range the guard blocks, not an address it connects to.
const IPV6_NAT64 = '64:ff9b::/96';

/** Discard-only (RFC 6666). */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a range the guard blocks, not an address it connects to.
const IPV6_DISCARD = '100::/64';

/** IETF protocol assignments (RFC 2928), Teredo `2001::/32` among them, an IPv4 address carried obfuscated. */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a range the guard blocks, not an address it connects to.
const IPV6_PROTOCOL_ASSIGNMENTS = '2001::/23';

/** Documentation (RFC 3849). */
const IPV6_DOCUMENTATION = '2001:db8::/32';

/** 6to4 (RFC 3056), an IPv4 address in bits 16 to 47 that a 6to4 relay reaches. */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a range the guard blocks, not an address it connects to.
const IPV6_6TO4 = '2002::/16';

/** Unique local addresses (RFC 4193), the private range of IPv6. */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a range the guard blocks, not an address it connects to.
const IPV6_UNIQUE_LOCAL = 'fc00::/7';

/** Link-local (RFC 4291). */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a range the guard blocks, not an address it connects to.
const IPV6_LINK_LOCAL = 'fe80::/10';

/** Site-local (RFC 3879, deprecated), still routed as private by some networks. */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a range the guard blocks, not an address it connects to.
const IPV6_SITE_LOCAL = 'fec0::/10';

/** Multicast (RFC 4291). */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- a range the guard blocks, not an address it connects to.
const IPV6_MULTICAST = 'ff00::/8';

/** Every range a webhook may not reach. */
const BLOCKED_RANGES: readonly string[] = [
  IPV4_THIS_NETWORK,
  IPV4_PRIVATE_10,
  IPV4_CGNAT,
  IPV4_LOOPBACK,
  IPV4_LINK_LOCAL,
  IPV4_PRIVATE_172,
  IPV4_PROTOCOL_ASSIGNMENTS,
  IPV4_DOCUMENTATION_1,
  IPV4_PRIVATE_192,
  IPV4_BENCHMARKING,
  IPV4_DOCUMENTATION_2,
  IPV4_DOCUMENTATION_3,
  IPV4_MULTICAST,
  IPV4_RESERVED,
  IPV6_UNSPECIFIED,
  IPV6_LOOPBACK,
  IPV6_IPV4_COMPATIBLE,
  IPV6_NAT64,
  IPV6_DISCARD,
  IPV6_PROTOCOL_ASSIGNMENTS,
  IPV6_DOCUMENTATION,
  IPV6_6TO4,
  IPV6_UNIQUE_LOCAL,
  IPV6_LINK_LOCAL,
  IPV6_SITE_LOCAL,
  IPV6_MULTICAST,
];

/** The loopback ranges, which `localhost` may resolve to when the guard allows it. */
const LOOPBACK_RANGES: readonly string[] = [
  IPV4_LOOPBACK,
  IPV6_LOOPBACK,
];

/** The only host name the loopback exception applies to. */
const LOCALHOST = 'localhost';

/** The address `::ffff:a.b.c.d`, as the WHATWG URL parser serialises it: `::ffff:` and two hextets. */
const IPV4_MAPPED = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/u;

const HEXADECIMAL = 16;
const BITS_PER_OCTET = 8;
const OCTET_MASK = 0xff;

/** What `net.isIP` answers for an IPv4 address. */
const IPV4_VERSION = 4;

/** Builds one `net.BlockList` of `ranges`, each written in CIDR notation. */
function toBlockList(ranges: readonly string[]): BlockList {
  const list = new BlockList();

  for (const range of ranges) {
    const [
      network = '',
      prefix = '',
    ] = range.split('/');

    list.addSubnet(
      network,
      Number(prefix),
      isIP(network) === IPV4_VERSION ? 'ipv4' : 'ipv6',
    );
  }

  return list;
}

const BLOCKED = toBlockList(BLOCKED_RANGES);
const LOOPBACK = toBlockList(LOOPBACK_RANGES);

/** Splits a hextet of an IPv4-mapped address into the two octets of the IPv4 address it carries. */
function hextetToOctets(hextet: string): string {
  const value = Number.parseInt(
    hextet,
    HEXADECIMAL,
  );

  return `${value >> BITS_PER_OCTET}.${value & OCTET_MASK}`;
}

/**
 * Returns an address with its family, unwrapping `::ffff:a.b.c.d` to `a.b.c.d`, so a mapped address
 * gets the verdict of the IPv4 address it carries.
 */
function toCheckedAddress(address: string): {
  readonly address: string;
  readonly family: AddressFamily;
} | null {
  const version = isIP(address);

  if (version === 0) {
    return null;
  }

  if (version === IPV4_VERSION) {
    return {
      address,
      family: 'ipv4',
    };
  }

  // The URL parser writes every spelling of an IPv6 address in one canonical, compressed form.
  const canonical = new URL(`http://[${address}]`).hostname.slice(
    1,
    -1,
  );

  const mapped = IPV4_MAPPED.exec(canonical);

  if (mapped === null) {
    return {
      address: canonical,
      family: 'ipv6',
    };
  }

  const [
    , high = '',
    low = '',
  ] = mapped;

  return {
    address: `${hextetToOctets(high)}.${hextetToOctets(low)}`,
    family: 'ipv4',
  };
}

/** Tells whether an address is in a blocked range; one that does not parse is blocked too. */
export function isBlocked(address: string): boolean {
  const checked = toCheckedAddress(address);

  return checked === null
    || BLOCKED.check(
      checked.address,
      checked.family,
    );
}

/** Tells whether an address is loopback; one that does not parse is not. */
function isLoopback(address: string): boolean {
  const checked = toCheckedAddress(address);

  return checked !== null
    && LOOPBACK.check(
      checked.address,
      checked.family,
    );
}

/**
 * Tells whether a host that resolved to `addresses` must not be called: any one of them is blocked,
 * unless the host is `localhost`, the exception is allowed and every address is loopback.
 *
 * @param host - The host name the addresses were resolved from.
 * @param addresses - Every address the host resolved to; none at all is not refused here.
 * @param allowLocalhostLoopback - Whether `localhost` may resolve to loopback, for development.
 */
export function isRefusedHost(
  host: string,
  addresses: readonly string[],
  allowLocalhostLoopback: boolean,
): boolean {
  if (
    allowLocalhostLoopback
    && host === LOCALHOST
    && addresses.every(isLoopback)
  ) {
    return false;
  }

  return addresses.some(isBlocked);
}

/** Returns the host of a URL as an address or a name, without the brackets of an IPv6 literal; `null` when it does not parse. */
export function hostOf(url: string): string | null {
  if (!URL.canParse(url)) {
    return null;
  }

  const { hostname } = new URL(url);

  return hostname.startsWith('[')
    ? hostname.slice(
        1,
        -1,
      )
    : hostname;
}

/** Resolves a host name to every one of its addresses, as `dns.lookup` with `all` does. */
export type HostLookup = (hostname: string) => Promise<readonly string[]>;

/** Resolves a host name with the system resolver, as connecting to it would. */
export const systemLookup: HostLookup = async (hostname) => {
  const addresses = await dnsLookup(
    hostname,
    { all: true },
  );

  return addresses.map((entry) => entry.address);
};
