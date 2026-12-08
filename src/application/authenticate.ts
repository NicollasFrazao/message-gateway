import type { RateLimit } from '../domain/account.js';
import { isWellFormedApiKey } from './api-key.js';
import { ApplicationError } from './errors.js';
import type { ApiKeyRepository, Clock, KeyGenerator } from './ports.js';

/** The most lookups kept; past it, the oldest is dropped, so random keys cannot grow memory without bound. */
const MAX_CACHE_ENTRIES = 10_000;

/** Bytes are written as two hexadecimal digits each. */
const HEX_RADIX = 16;
const HEX_DIGITS_PER_BYTE = 2;

/** What authenticating needs. */
export interface AuthenticatorDependencies {
  apiKeys: ApiKeyRepository;
  keys: KeyGenerator;
  clock: Clock;
  /** How long a lookup, found or not, is reused; 0 turns the cache off. */
  cacheTtlMs: number;
}

/** The account a request acts for, and the rate limit it submits under. */
export interface AuthenticatedAccount {
  readonly accountId: string;
  readonly rateLimit: RateLimit;
}

/** A cached lookup: the account the key belongs to, or `null` for a key that is unknown or revoked. */
interface CacheEntry {
  account: AuthenticatedAccount | null;
  expiresAt: number;
}

/**
 * Tells which account an API key belongs to, and the rate limit of that account.
 *
 * @remarks
 * Every lookup, found or not, is cached for `cacheTtlMs`, keyed by the key's hash, so a burst of
 * requests costs one query. The price is the revocation lag: a revoked key keeps working until its
 * entry expires, and a key created after a failed lookup is refused until then. A changed account
 * rate limit is likewise seen once the entry expires.
 */
export class Authenticator {
  readonly #dependencies: AuthenticatorDependencies;

  readonly #cache = new Map<string, CacheEntry>();

  constructor(dependencies: AuthenticatorDependencies) {
    this.#dependencies = dependencies;
  }

  /**
   * Finds the account that owns `apiKey`, with its rate limit.
   *
   * @throws {@link ApplicationError} `unauthenticated` when the key is malformed, unknown or revoked.
   */
  async authenticate(apiKey: string): Promise<AuthenticatedAccount> {
    if (!isWellFormedApiKey(apiKey)) {
      throw unauthenticated();
    }

    const keyHash = this.#dependencies.keys.sha256(apiKey);
    const cacheKey = toHex(keyHash);
    const now = this.#dependencies.clock.now().getTime();
    const cached = this.#cache.get(cacheKey);
    let account: AuthenticatedAccount | null;

    if (
      cached !== undefined
      && cached.expiresAt > now
    ) {
      account = cached.account;
    } else {
      const found = await this.#dependencies.apiKeys.findActiveByHash(keyHash);

      account = found === null
        ? null
        : {
            accountId: found.accountId,
            rateLimit: found.rateLimit,
          };

      this.#remember(
        cacheKey,
        {
          account,
          expiresAt: now + this.#dependencies.cacheTtlMs,
        },
      );
    }

    if (account === null) {
      throw unauthenticated();
    }

    return account;
  }

  #remember(
    cacheKey: string,
    entry: CacheEntry,
  ): void {
    if (this.#dependencies.cacheTtlMs <= 0) {
      return;
    }

    // Re-inserting moves the key to the end, so the first key in the map is the oldest.
    this.#cache.delete(cacheKey);

    if (this.#cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.#cache.keys().next();

      if (oldest.done !== true) {
        this.#cache.delete(oldest.value);
      }
    }

    this.#cache.set(
      cacheKey,
      entry,
    );
  }
}

function unauthenticated(): ApplicationError {
  return new ApplicationError(
    'unauthenticated',
    'a valid API key is required',
  );
}

function toHex(bytes: Uint8Array): string {
  return Array.from(
    bytes,
    (byte) => byte.toString(HEX_RADIX).padStart(
      HEX_DIGITS_PER_BYTE,
      '0',
    ),
  ).join('');
}
