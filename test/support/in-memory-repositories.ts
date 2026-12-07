import type { ActiveApiKey, AccountRepository, ApiKeyRecord, ApiKeyRepository } from '../../src/application/ports.js';
import type { Account } from '../../src/domain/account.js';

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

/** API keys in an array, refusing a duplicate hash as the unique constraint does; counts its lookups. */
export class InMemoryApiKeyRepository implements ApiKeyRepository {
  /** Every stored key, in the order it was created. */
  readonly keys: StoredKey[] = [];

  /** How many times {@link InMemoryApiKeyRepository.findActiveByHash} was called. */
  lookups = 0;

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

    return Promise.resolve(found === undefined
      ? null
      : {
          id: found.record.id,
          accountId: found.record.accountId,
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
