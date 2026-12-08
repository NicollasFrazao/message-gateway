import type {
  ActiveApiKey,
  AccountRepository,
  ApiKeyRecord,
  ApiKeyRepository,
  OptOutCandidate,
  OptOutListQuery,
  OptOutRepository,
  StoredOptOut,
} from '../../src/application/ports.js';
import type { Account } from '../../src/domain/account.js';
import type { Channel } from '../../src/domain/channel.js';
import type { OptOut } from '../../src/domain/opt-out.js';

/** Accounts in a `Map`, refusing a duplicate id as the primary key does. */
export class InMemoryAccountRepository implements AccountRepository {
  /** Every stored account, by id. */
  readonly accounts = new Map<string, Account>();

  /** {@inheritDoc AccountRepository.create} */
  create(account: Account): Promise<void> {
    if (this.accounts.has(account.id)) {
      return Promise.reject(new Error(`duplicate account id ${account.id}`));
    }

    this.accounts.set(
      account.id,
      account,
    );

    return Promise.resolve();
  }

  /** {@inheritDoc AccountRepository.findById} */
  findById(id: string): Promise<Account | null> {
    return Promise.resolve(this.accounts.get(id) ?? null);
  }
}

/** A stored key and when it was revoked. */
interface StoredKey {
  record: ApiKeyRecord;
  revokedAt: Date | null;
}

/** Whether two byte arrays hold the same bytes. */
const sameBytes = (
  left: Uint8Array,
  right: Uint8Array,
): boolean => left.length === right.length && left.every((
  byte,
  index,
) => byte === right[index]);

/**
 * API keys in an array, refusing a duplicate hash as the unique constraint does; counts its lookups.
 *
 * @remarks
 * A lookup reads the rate limit from `accounts`, as the table's join does.
 */
export class InMemoryApiKeyRepository implements ApiKeyRepository {
  /** Every stored key, in the order it was created. */
  readonly keys: StoredKey[] = [];

  readonly #accounts: InMemoryAccountRepository;

  /** How many times {@link InMemoryApiKeyRepository.findActiveByHash} was called. */
  lookups = 0;

  /**
   * Creates an empty repository.
   *
   * @param accounts - The accounts the keys belong to.
   */
  constructor(accounts: InMemoryAccountRepository) {
    this.#accounts = accounts;
  }

  /** {@inheritDoc ApiKeyRepository.create} */
  create(key: ApiKeyRecord): Promise<void> {
    if (this.keys.some((stored) => sameBytes(
      stored.record.keyHash,
      key.keyHash,
    ))) {
      return Promise.reject(new Error('duplicate key hash'));
    }

    this.keys.push({
      record: {
        ...key,
        keyHash: Uint8Array.from(key.keyHash),
      },
      revokedAt: null,
    });

    return Promise.resolve();
  }

  /** {@inheritDoc ApiKeyRepository.findActiveByHash} */
  findActiveByHash(keyHash: Uint8Array): Promise<ActiveApiKey | null> {
    this.lookups += 1;

    const found = this.keys.find((stored) => stored.revokedAt === null && sameBytes(
      stored.record.keyHash,
      keyHash,
    ));

    const account = found === undefined ? undefined : this.#accounts.accounts.get(found.record.accountId);

    return Promise.resolve(found === undefined || account === undefined
      ? null
      : {
          id: found.record.id,
          accountId: found.record.accountId,
          rateLimit: account.rateLimit,
        });
  }

  /** {@inheritDoc ApiKeyRepository.revoke} */
  revoke(
    id: string,
    at: Date,
  ): Promise<void> {
    const found = this.keys.find((stored) => stored.record.id === id);

    if (found !== undefined) {
      found.revokedAt ??= at;
    }

    return Promise.resolve();
  }
}

/** Orders ids by code unit; the contract uses ids that every collation orders the same way. */
function compareIds(
  left: string,
  right: string,
): number {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

/** Whether `optOut` comes after the (`createdAt`, `id`) position, in the order the table's index keeps. */
function isAfter(
  optOut: OptOut,
  position: {
    createdAt: Date;
    id: string;
  },
): boolean {
  const difference = optOut.createdAt.getTime() - position.createdAt.getTime();

  return difference > 0 || (difference === 0 && optOut.id > position.id);
}

/** Opt-outs in an array, unique per account, channel and recipient as the table's constraint makes them. */
export class InMemoryOptOutRepository implements OptOutRepository {
  /** Every stored opt-out, in the order it was stored. */
  readonly optOuts: OptOut[] = [];

  /** {@inheritDoc OptOutRepository.insertOrGet} */
  insertOrGet(optOut: OptOut): Promise<StoredOptOut> {
    const existing = this.optOuts.find((stored) => stored.accountId === optOut.accountId
      && stored.channel === optOut.channel
      && stored.recipient === optOut.recipient);

    if (existing !== undefined) {
      return Promise.resolve({
        optOut: existing,
        created: false,
      });
    }

    this.optOuts.push(optOut);

    return Promise.resolve({
      optOut,
      created: true,
    });
  }

  /** {@inheritDoc OptOutRepository.findById} */
  findById(
    accountId: string,
    id: string,
  ): Promise<OptOut | null> {
    return Promise.resolve(this.optOuts.find((stored) => stored.accountId === accountId && stored.id === id) ?? null);
  }

  /** {@inheritDoc OptOutRepository.list} */
  list(query: OptOutListQuery): Promise<OptOut[]> {
    const { after } = query;

    return Promise.resolve(this.optOuts
      .filter((stored) => stored.accountId === query.accountId
        && (query.channel === undefined || stored.channel === query.channel)
        && (after === undefined || isAfter(
          stored,
          after,
        )))
      .toSorted((
        left,
        right,
      ) => left.createdAt.getTime() - right.createdAt.getTime() || compareIds(
        left.id,
        right.id,
      ))
      .slice(
        0,
        query.limit,
      ));
  }

  /** {@inheritDoc OptOutRepository.delete} */
  delete(
    accountId: string,
    id: string,
  ): Promise<boolean> {
    const index = this.optOuts.findIndex((stored) => stored.accountId === accountId && stored.id === id);

    if (index === -1) {
      return Promise.resolve(false);
    }

    this.optOuts.splice(
      index,
      1,
    );

    return Promise.resolve(true);
  }

  /** {@inheritDoc OptOutRepository.isOptedOut} */
  isOptedOut(
    accountId: string,
    channel: Channel,
    recipient: string,
  ): Promise<boolean> {
    return Promise.resolve(this.optOuts.some((stored) => stored.accountId === accountId
      && stored.channel === channel
      && stored.recipient === recipient));
  }

  /** {@inheritDoc OptOutRepository.findOptedOut} */
  findOptedOut(
    accountId: string,
    candidates: readonly OptOutCandidate[],
  ): Promise<OptOutCandidate[]> {
    return Promise.resolve(this.optOuts
      .filter((stored) => stored.accountId === accountId
        && candidates.some((candidate) => candidate.channel === stored.channel
          && candidate.recipient === stored.recipient))
      .map((stored) => ({
        channel: stored.channel,
        recipient: stored.recipient,
      })));
  }
}
