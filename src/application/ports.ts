import type { Account } from '../domain/account.js';

/** Where accounts are stored. */
export interface AccountRepository {
  /**
   * Stores a new account.
   *
   * @throws whatever the store throws when an account with the same id exists.
   */
  create(account: Account): Promise<void>;

  /** The account with this id, or `null` when there is none. */
  findById(id: string): Promise<Account | null>;
}

/** An API key as stored: never the key itself, only its hash and the prefix shown to people. */
export interface ApiKeyRecord {
  readonly id: string;
  readonly accountId: string;
  /** The SHA-256 of the whole key, 32 bytes. */
  readonly keyHash: Uint8Array;
  /** The first characters of the key, enough to tell keys apart in a list. */
  readonly keyPrefix: string;
  readonly createdAt: Date;
}

/** An API key that has not been revoked, as authentication needs it. */
export interface ActiveApiKey {
  readonly id: string;
  readonly accountId: string;
}

/** Where API keys are stored. */
export interface ApiKeyRepository {
  /**
   * Stores a new key.
   *
   * @throws whatever the store throws when the hash is already stored or the account does not exist.
   */
  create(key: ApiKeyRecord): Promise<void>;

  /** The key with this hash when it exists and is not revoked, or `null`. */
  findActiveByHash(keyHash: Uint8Array): Promise<ActiveApiKey | null>;

  /** Revokes the key at `at`; revoking a revoked or unknown key changes nothing. */
  revoke(
    id: string,
    at: Date,
  ): Promise<void>;
}

/** The current time, so use cases never read the system clock themselves. */
export interface Clock {
  now(): Date;
}

/** New unique ids for stored records. */
export interface IdGenerator {
  /** A new id, never returned before. */
  next(): string;
}

/** The randomness and the hashing behind API keys, which the application cannot import itself. */
export interface KeyGenerator {
  /** A new secret from a cryptographically secure source, as base64url text without padding. */
  randomSecret(): string;

  /** The SHA-256 of the UTF-8 bytes of `text`, 32 bytes. */
  sha256(text: string): Uint8Array;
}
