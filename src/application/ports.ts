import type { Account } from '../domain/account.js';
import type { Channel } from '../domain/channel.js';
import type { OptOut } from '../domain/opt-out.js';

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

/** Where a page of opt-outs resumes: just after the opt-out created at `createdAt` with this id. */
export interface OptOutCursor {
  readonly createdAt: Date;
  readonly id: string;
}

/** Which opt-outs of an account to list, in (`createdAt`, `id`) order. */
export interface OptOutListQuery {
  readonly accountId: string;
  /** Only this channel's opt-outs; every channel when left out. */
  readonly channel?: Channel;
  /** Only the opt-outs after this one; from the first when left out. */
  readonly after?: OptOutCursor;
  /** The most opt-outs returned. */
  readonly limit: number;
}

/** An opt-out as {@link OptOutRepository.insertOrGet} found it, and whether this call stored it. */
export interface StoredOptOut {
  readonly optOut: OptOut;
  /** `true` when this call stored it, `false` when the account had already opted the recipient out. */
  readonly created: boolean;
}

/**
 * Where opt-outs are stored.
 *
 * @remarks
 * Every read and the delete take the account id, so an account never reaches another account's
 * opt-outs, even with a valid id.
 */
export interface OptOutRepository {
  /**
   * Stores the opt-out, or finds the one the account already has for the same channel and recipient.
   *
   * @throws whatever the store throws when the account does not exist.
   */
  insertOrGet(optOut: OptOut): Promise<StoredOptOut>;

  /** The account's opt-out with this id, or `null` when it has none. */
  findById(
    accountId: string,
    id: string,
  ): Promise<OptOut | null>;

  /** At most `limit` opt-outs of the account, in (`createdAt`, `id`) order. */
  list(query: OptOutListQuery): Promise<OptOut[]>;

  /** Deletes the account's opt-out with this id; `false` when it has none. */
  delete(
    accountId: string,
    id: string,
  ): Promise<boolean>;

  /** Whether the account has opted out the normalised `recipient` on `channel`. */
  isOptedOut(
    accountId: string,
    channel: Channel,
    recipient: string,
  ): Promise<boolean>;
}
