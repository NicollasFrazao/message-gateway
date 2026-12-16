import { isIP } from 'node:net';
import type { WebhookDestinationGuard, WebhookDestinationVerdict } from '../application/ports.js';
import {
  type HostLookup,
  hostOf,
  isBlocked,
  isRefusedHost,
  systemLookup,
} from './blocked-addresses.js';

export type { HostLookup } from './blocked-addresses.js';

/** How a {@link DnsWebhookDestinationGuard} resolves names, and whether `localhost` may be called. */
export interface DnsWebhookDestinationGuardOptions {
  /**
   * Allows `localhost` when every address it resolves to is loopback, for development; no other name
   * and no address literal gets the exception.
   */
  readonly allowLocalhostLoopback: boolean;
  /** Resolves host names; the system resolver when left out. */
  readonly lookup?: HostLookup;
}

/**
 * Guards webhook destinations by resolving their host with `dns.lookup` and checking every address
 * against one `net.BlockList` of the private and reserved ranges.
 *
 * @remarks
 * An address literal is checked without a lookup. A name is blocked when any one of its addresses is
 * in the list, since a connection may use any of them. An IPv4-mapped IPv6 address is unwrapped and
 * checked as the IPv4 address it carries.
 */
export class DnsWebhookDestinationGuard implements WebhookDestinationGuard {
  readonly #allowLocalhostLoopback: boolean;

  readonly #lookup: HostLookup;

  constructor(options: DnsWebhookDestinationGuardOptions) {
    this.#allowLocalhostLoopback = options.allowLocalhostLoopback;
    this.#lookup = options.lookup ?? systemLookup;
  }

  /** {@inheritDoc WebhookDestinationGuard.check} */
  async check(url: string): Promise<WebhookDestinationVerdict> {
    const host = hostOf(url);

    if (
      host === null
      || host === ''
    ) {
      return 'unresolvable';
    }

    if (isIP(host) !== 0) {
      return isBlocked(host)
        ? 'blocked'
        : 'allowed';
    }

    const addresses = await this.#resolve(host);

    if (addresses.length === 0) {
      return 'unresolvable';
    }

    return isRefusedHost(
      host,
      addresses,
      this.#allowLocalhostLoopback,
    )
      ? 'blocked'
      : 'allowed';
  }

  /** Resolves `host`; a lookup that fails answers no address, which the caller reads as unresolvable. */
  async #resolve(host: string): Promise<readonly string[]> {
    try {
      return await this.#lookup(host);
    } catch {
      return [];
    }
  }
}
