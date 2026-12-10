import type {
  ActiveApiKey,
  AccountRepository,
  ApiKeyRecord,
  ApiKeyRepository,
  OptOutCandidate,
  OptOutListQuery,
  OptOutRepository,
  StoredOptOut,
  WebhookCreation,
  WebhookDeletion,
  WebhookListQuery,
  WebhookRepository,
} from '../../src/application/ports.js';
import type { Account } from '../../src/domain/account.js';
import type { Channel } from '../../src/domain/channel.js';
import type { OptOut } from '../../src/domain/opt-out.js';
import type { Webhook } from '../../src/domain/webhook.js';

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
  optOut: {
    createdAt: Date;
    id: string;
  },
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

/** A stored webhook and when it was deleted, `null` while it is live. */
interface WebhookRecord {
  webhook: Webhook;
  deletedAt: Date | null;
}

/** Webhooks in an array, deleted ones kept but never found, as the table keeps them. */
export class InMemoryWebhookRepository implements WebhookRepository {
  /** Every stored webhook, deleted ones included, in the order they were stored. */
  readonly records: WebhookRecord[] = [];

  /** {@inheritDoc WebhookRepository.create} */
  create(
    webhook: Webhook,
    max: number,
  ): Promise<WebhookCreation> {
    if (this.records.some((record) => record.webhook.id === webhook.id)) {
      return Promise.reject(new Error(`duplicate webhook id ${webhook.id}`));
    }

    if (this.#live(webhook.accountId).length >= max) {
      return Promise.resolve('limit_reached');
    }

    this.records.push({
      webhook,
      deletedAt: null,
    });

    return Promise.resolve('created');
  }

  /** {@inheritDoc WebhookRepository.findById} */
  findById(
    accountId: string,
    id: string,
  ): Promise<Webhook | null> {
    return Promise.resolve(this.#find(
      accountId,
      id,
    )?.webhook ?? null);
  }

  /** {@inheritDoc WebhookRepository.list} */
  list(query: WebhookListQuery): Promise<Webhook[]> {
    const { after } = query;

    return Promise.resolve(this.#live(query.accountId)
      .filter((webhook) => after === undefined || isAfter(
        webhook,
        after,
      ))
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

  /** {@inheritDoc WebhookRepository.update} */
  update(
    webhook: Webhook,
    expectedVersion: number,
  ): Promise<boolean> {
    const record = this.#find(
      webhook.accountId,
      webhook.id,
    );

    if (record?.webhook.version !== expectedVersion) {
      return Promise.resolve(false);
    }

    record.webhook = webhook;

    return Promise.resolve(true);
  }

  /** {@inheritDoc WebhookRepository.delete} */
  delete(deletion: WebhookDeletion): Promise<boolean> {
    const record = this.#find(
      deletion.accountId,
      deletion.id,
    );

    if (record?.webhook.version !== deletion.expectedVersion) {
      return Promise.resolve(false);
    }

    record.deletedAt = deletion.now;

    return Promise.resolve(true);
  }

  /** The live webhooks of these accounts, disabled ones included, as `LiveWebhookReader.liveOf` reads them. */
  liveOf(accountIds: readonly string[]): Promise<Webhook[]> {
    return Promise.resolve(this.records
      .filter((record) => record.deletedAt === null
        && accountIds.includes(record.webhook.accountId))
      .map((record) => record.webhook));
  }

  /** The live record of the account's webhook with this id. */
  #find(
    accountId: string,
    id: string,
  ): WebhookRecord | undefined {
    return this.records.find((record) => record.deletedAt === null
      && record.webhook.accountId === accountId
      && record.webhook.id === id);
  }

  /** The live webhooks of the account, in the order they were stored. */
  #live(accountId: string): Webhook[] {
    return this.records
      .filter((record) => record.deletedAt === null
        && record.webhook.accountId === accountId)
      .map((record) => record.webhook);
  }
}
