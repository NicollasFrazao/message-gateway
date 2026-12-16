import type {
  IdempotencyKeyReference,
  IdempotencyNamespace,
  IdempotencyRecord,
  IdempotencyStore,
  MessageBatchRepository,
  MessageEventListQuery,
  MessageListQuery,
  MessageRepository,
  MessageSummary,
  OptOutRepository,
  Outbox,
  OutboxEntry,
  StoredMessage,
  StoredMessageBatch,
  StoredMessageEvent,
  SubmissionScope,
  SubmissionUnitOfWork,
} from '../../src/application/ports.js';
import type { MessageBatch } from '../../src/domain/message-batch.js';
import type { Message } from '../../src/domain/message.js';
import { InMemoryOptOutRepository, InMemoryWebhookRepository } from './in-memory-repositories.js';
import { InMemoryWebhookDeliveries } from './in-memory-webhook-deliveries.js';

/** The key of a message, as the table's primary key makes it: id and creation time. */
function messageKey(
  id: string,
  createdAt: Date,
): string {
  return `${id}@${createdAt.toISOString()}`;
}

/** The key of an idempotency record: the account, the namespace and the key, which cannot run into each other. */
function idempotencyKey(
  accountId: string,
  key: string,
  namespace: IdempotencyNamespace = 'message',
): string {
  return JSON.stringify([
    accountId,
    namespace,
    key,
  ]);
}

/** The read model of a message, as the store would give it back. */
function storedMessageOf(
  message: Message,
  batchId: string | null = null,
): StoredMessage {
  return {
    id: message.id,
    accountId: message.accountId,
    batchId,
    channel: message.channel,
    recipient: message.recipient.value,
    content: message.content,
    metadata: message.metadata,
    status: message.status,
    attempts: message.attempts,
    scheduledAt: message.scheduledAt,
    expiresAt: message.expiresAt,
    createdAt: message.acceptedAt,
    webhookIds: message.webhookIds,
    events: message.events,
  };
}

/** Compares two messages in the list order, newest first: (`createdAt`, `id`) descending. */
function newestFirst(
  left: MessageSummary,
  right: MessageSummary,
): number {
  const difference = right.createdAt.getTime() - left.createdAt.getTime();

  if (difference !== 0) {
    return difference;
  }

  if (left.id === right.id) {
    return 0;
  }

  return left.id < right.id ? 1 : -1;
}

/** Whether `message` passes every filter of `query`, its account and cursor included. */
function matches(
  message: MessageSummary,
  query: MessageListQuery,
): boolean {
  const { before } = query;

  return message.accountId === query.accountId
    && (query.status === undefined || message.status === query.status)
    && (query.channel === undefined || message.channel === query.channel)
    && (query.batchId === undefined || message.batchId === query.batchId)
    && (query.createdFrom === undefined || message.createdAt >= query.createdFrom)
    && (query.createdTo === undefined || message.createdAt < query.createdTo)
    && (before === undefined || newestFirst(
      message,
      {
        ...message,
        createdAt: before.createdAt,
        id: before.id,
      },
    ) > 0);
}

/** The list read model of a stored message: everything but its events. */
function summaryOf(message: StoredMessage): MessageSummary {
  return {
    id: message.id,
    accountId: message.accountId,
    batchId: message.batchId,
    channel: message.channel,
    recipient: message.recipient,
    content: message.content,
    metadata: message.metadata,
    status: message.status,
    attempts: message.attempts,
    scheduledAt: message.scheduledAt,
    expiresAt: message.expiresAt,
    createdAt: message.createdAt,
    webhookIds: message.webhookIds,
  };
}

/** Messages in a `Map`, refusing a duplicate (id, creation time) as the primary key does. */
export class InMemoryMessageRepository implements MessageRepository {
  /** Every stored message, by id and creation time. */
  readonly messages = new Map<string, StoredMessage>();

  /** {@inheritDoc MessageRepository.insert} */
  insert(message: Message): Promise<void> {
    const key = messageKey(
      message.id,
      message.acceptedAt,
    );

    if (this.messages.has(key)) {
      return Promise.reject(new Error(`duplicate message ${message.id}`));
    }

    this.messages.set(
      key,
      storedMessageOf(message),
    );

    return Promise.resolve();
  }

  /** {@inheritDoc MessageRepository.insertMany} */
  insertMany(
    messages: readonly Message[],
    batchId: string | null,
  ): Promise<void> {
    const keys = messages.map((message) => messageKey(
      message.id,
      message.acceptedAt,
    ));

    if (
      new Set(keys).size !== keys.length
      || keys.some((key) => this.messages.has(key))
    ) {
      return Promise.reject(new Error('duplicate message in the batch'));
    }

    for (const [
      index,
      message,
    ] of messages.entries()) {
      this.messages.set(
        keys[index] ?? '',
        storedMessageOf(
          message,
          batchId,
        ),
      );
    }

    return Promise.resolve();
  }

  /** {@inheritDoc MessageRepository.findById} */
  findById(
    accountId: string,
    id: string,
  ): Promise<StoredMessage | null> {
    const found = [...this.messages.values()].find((message) => message.accountId === accountId
      && message.id === id);

    return Promise.resolve(found ?? null);
  }

  /** {@inheritDoc MessageRepository.listEvents} */
  async listEvents(
    accountId: string,
    messageId: string,
    query: MessageEventListQuery,
  ): Promise<StoredMessageEvent[] | null> {
    const message = await this.findById(
      accountId,
      messageId,
    );

    if (message === null) {
      return null;
    }

    return message.events
      .map((
        event,
        index,
      ): StoredMessageEvent => ({
        ...event,
        seq: index + 1,
      }))
      .filter((event) => query.after === undefined || event.seq > query.after)
      .slice(
        0,
        query.limit,
      );
  }

  /** {@inheritDoc MessageRepository.list} */
  list(query: MessageListQuery): Promise<MessageSummary[]> {
    return Promise.resolve([...this.messages.values()]
      .filter((message) => matches(
        message,
        query,
      ))
      .toSorted(newestFirst)
      .slice(
        0,
        query.limit,
      )
      .map(summaryOf));
  }
}

/**
 * Idempotency records in a `Map`, refusing a duplicate (account, key) as the primary key does, with
 * locks owned by a transaction of {@link InMemorySubmissionUnitOfWork}.
 *
 * @remarks
 * Used on its own, outside a transaction, a lock lasts the call, as an advisory transaction lock on a
 * pool lasts one statement: `tryLock` answers whether some open transaction holds it.
 */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  /** Every stored record, by account and key. */
  readonly records = new Map<string, IdempotencyRecord>();

  /** The owner of each held lock, by account and key. */
  readonly #locks = new Map<string, symbol>();

  /** {@inheritDoc IdempotencyStore.tryLock} */
  tryLock(
    accountId: string,
    key: string,
  ): Promise<boolean> {
    return Promise.resolve(!this.#locks.has(idempotencyKey(
      accountId,
      key,
    )));
  }

  /** {@inheritDoc IdempotencyStore.tryLockMany} */
  tryLockMany(
    accountId: string,
    keys: readonly IdempotencyKeyReference[],
  ): Promise<boolean> {
    return Promise.resolve(keys.every((reference) => !this.#locks.has(idempotencyKey(
      accountId,
      reference.key,
      reference.namespace,
    ))));
  }

  /** {@inheritDoc IdempotencyStore.find} */
  find(
    accountId: string,
    key: string,
  ): Promise<IdempotencyRecord | null> {
    return Promise.resolve(this.records.get(idempotencyKey(
      accountId,
      key,
    )) ?? null);
  }

  /** {@inheritDoc IdempotencyStore.findMany} */
  findMany(
    accountId: string,
    keys: readonly IdempotencyKeyReference[],
  ): Promise<IdempotencyRecord[]> {
    return Promise.resolve(keys.flatMap((reference) => {
      const record = this.records.get(idempotencyKey(
        accountId,
        reference.key,
        reference.namespace,
      ));

      return record === undefined ? [] : [record];
    }));
  }

  /** {@inheritDoc IdempotencyStore.save} */
  save(record: IdempotencyRecord): Promise<void> {
    return this.saveMany([record]);
  }

  /** {@inheritDoc IdempotencyStore.saveMany} */
  saveMany(records: readonly IdempotencyRecord[]): Promise<void> {
    const keys = records.map((record) => idempotencyKey(
      record.accountId,
      record.key,
      record.namespace,
    ));

    if (
      new Set(keys).size !== keys.length
      || keys.some((key) => this.records.has(key))
    ) {
      return Promise.reject(new Error('duplicate idempotency key'));
    }

    for (const [
      index,
      record,
    ] of records.entries()) {
      this.records.set(
        keys[index] ?? '',
        record,
      );
    }

    return Promise.resolve();
  }

  /** Takes the lock for `owner` unless another owner holds it; taking it again is allowed, as PostgreSQL allows it. */
  lockFor(
    owner: symbol,
    accountId: string,
    key: string,
    namespace: IdempotencyNamespace = 'message',
  ): boolean {
    const lockKey = idempotencyKey(
      accountId,
      key,
      namespace,
    );

    const holder = this.#locks.get(lockKey);

    if (
      holder !== undefined
      && holder !== owner
    ) {
      return false;
    }

    this.#locks.set(
      lockKey,
      owner,
    );

    return true;
  }

  /** Releases every lock `owner` holds, as the end of its transaction does. */
  releaseAll(owner: symbol): void {
    for (const [
      lockKey,
      holder,
    ] of this.#locks) {
      if (holder === owner) {
        this.#locks.delete(lockKey);
      }
    }
  }
}

/** What the drain keeps on an outbox entry besides the entry: its delivery count and its claim, if any. */
export interface OutboxDrainState {
  attempts: number;
  /** The end of the lease and the fencing token of the current claim, or `undefined` when unclaimed. */
  claim?: {
    lockedUntil: Date;
    claimToken: string;
  };
}

/** The outbox in an array, refusing a second entry for one message as the primary key does. */
export class InMemoryOutbox implements Outbox {
  /** Every entry, in the order it was added. */
  readonly entries: OutboxEntry[] = [];

  /** The drain's state of each entry, by the entry it belongs to; an entry without one is unclaimed, never delivered. */
  readonly drainState = new WeakMap<OutboxEntry, OutboxDrainState>();

  /** {@inheritDoc Outbox.add} */
  add(entry: OutboxEntry): Promise<void> {
    if (this.entries.some((stored) => stored.messageId === entry.messageId
      && stored.messageCreatedAt.getTime() === entry.messageCreatedAt.getTime())) {
      return Promise.reject(new Error(`duplicate outbox entry for ${entry.messageId}`));
    }

    this.entries.push(entry);

    return Promise.resolve();
  }

  /** {@inheritDoc Outbox.addMany} */
  async addMany(entries: readonly OutboxEntry[]): Promise<void> {
    for (const entry of entries) {
      await this.add(entry);
    }
  }
}

/** Batches in a `Map`, refusing a duplicate (id, creation time) as the primary key does. */
export class InMemoryMessageBatchRepository implements MessageBatchRepository {
  /** Every stored batch, by id and creation time. */
  readonly batches = new Map<string, StoredMessageBatch>();

  /** {@inheritDoc MessageBatchRepository.insert} */
  insert(batch: MessageBatch): Promise<void> {
    const key = messageKey(
      batch.id,
      batch.createdAt,
    );

    if (this.batches.has(key)) {
      return Promise.reject(new Error(`duplicate batch ${batch.id}`));
    }

    this.batches.set(
      key,
      {
        id: batch.id,
        accountId: batch.accountId,
        createdAt: batch.createdAt,
        itemCount: batch.itemCount,
        counts: batch.counts,
        results: batch.results,
      },
    );

    return Promise.resolve();
  }

  /** {@inheritDoc MessageBatchRepository.findById} */
  findById(
    accountId: string,
    id: string,
  ): Promise<StoredMessageBatch | null> {
    return Promise.resolve([...this.batches.values()].find((batch) => batch.accountId === accountId
      && batch.id === id) ?? null);
  }
}

/** The stores a unit of work commits into. */
export interface InMemorySubmissionStores {
  messages: InMemoryMessageRepository;
  idempotency: InMemoryIdempotencyStore;
  outbox: InMemoryOutbox;
  optOuts: OptOutRepository;
  batches: InMemoryMessageBatchRepository;
  /** The webhooks the scope reads the live ones of. */
  webhooks: InMemoryWebhookRepository;
  webhookDeliveries: InMemoryWebhookDeliveries;
}

/**
 * A submission transaction over in-memory stores: writes are staged and land in the stores only when
 * the work resolves, and the idempotency locks it took are released when it ends.
 *
 * @remarks
 * Reads see the stores and the transaction's own staged writes, as READ COMMITTED does. Two runs can
 * be open at once, so a test can hold a key in one and see another refused.
 */
export class InMemorySubmissionUnitOfWork implements SubmissionUnitOfWork {
  readonly stores: InMemorySubmissionStores;

  /** How many runs committed; a test of a rollback checks that it did not grow. */
  commits = 0;

  constructor(stores: Partial<InMemorySubmissionStores> = {}) {
    this.stores = {
      messages: stores.messages ?? new InMemoryMessageRepository(),
      idempotency: stores.idempotency ?? new InMemoryIdempotencyStore(),
      outbox: stores.outbox ?? new InMemoryOutbox(),
      optOuts: stores.optOuts ?? new InMemoryOptOutRepository(),
      batches: stores.batches ?? new InMemoryMessageBatchRepository(),
      webhooks: stores.webhooks ?? new InMemoryWebhookRepository(),
      webhookDeliveries: stores.webhookDeliveries ?? new InMemoryWebhookDeliveries(),
    };
  }

  /** {@inheritDoc SubmissionUnitOfWork.run} */
  async run<Result>(work: (scope: SubmissionScope) => Promise<Result>): Promise<Result> {
    const owner = Symbol('transaction');

    const staged = {
      messages: new InMemoryMessageRepository(),
      idempotency: new InMemoryIdempotencyStore(),
      outbox: new InMemoryOutbox(),
      batches: new InMemoryMessageBatchRepository(),
      webhookDeliveries: new InMemoryWebhookDeliveries(),
    };

    const { stores } = this;

    const scope: SubmissionScope = {
      messages: {
        insert: async (message) => {
          if (stores.messages.messages.has(messageKey(
            message.id,
            message.acceptedAt,
          ))) {
            throw new Error(`duplicate message ${message.id}`);
          }

          await staged.messages.insert(message);
        },
        insertMany: async (
          messages,
          batchId,
        ) => {
          if (messages.some((message) => stores.messages.messages.has(messageKey(
            message.id,
            message.acceptedAt,
          )))) {
            throw new Error('duplicate message in the batch');
          }

          await staged.messages.insertMany(
            messages,
            batchId,
          );
        },
        findById: async (
          accountId,
          id,
        ) => await staged.messages.findById(
          accountId,
          id,
        ) ?? stores.messages.findById(
          accountId,
          id,
        ),
        listEvents: (
          accountId,
          messageId,
          query,
        ) => stores.messages.listEvents(
          accountId,
          messageId,
          query,
        ),
        list: (query) => stores.messages.list(query),
      },
      idempotency: {
        tryLock: (
          accountId,
          key,
        ) => Promise.resolve(stores.idempotency.lockFor(
          owner,
          accountId,
          key,
        )),
        tryLockMany: (
          accountId,
          keys,
        ) => Promise.resolve(keys.map((reference) => stores.idempotency.lockFor(
          owner,
          accountId,
          reference.key,
          reference.namespace,
        )).every(Boolean)),
        findMany: async (
          accountId,
          keys,
        ) => [
          ...await staged.idempotency.findMany(
            accountId,
            keys,
          ),
          ...await stores.idempotency.findMany(
            accountId,
            keys,
          ),
        ],
        find: async (
          accountId,
          key,
        ) => await staged.idempotency.find(
          accountId,
          key,
        ) ?? stores.idempotency.find(
          accountId,
          key,
        ),
        save: async (record) => {
          if (await stores.idempotency.find(
            record.accountId,
            record.key,
          ) !== null) {
            throw new Error(`duplicate idempotency key ${record.key}`);
          }

          await staged.idempotency.save(record);
        },
        saveMany: async (records) => {
          if ((await stores.idempotency.findMany(
            records[0]?.accountId ?? '',
            records,
          )).length > 0
          ) {
            throw new Error('duplicate idempotency key');
          }

          await staged.idempotency.saveMany(records);
        },
      },
      outbox: {
        add: (entry) => staged.outbox.add(entry),
        addMany: (entries) => staged.outbox.addMany(entries),
      },
      optOuts: stores.optOuts,
      batches: {
        insert: (batch) => staged.batches.insert(batch),
        findById: async (
          accountId,
          id,
        ) => await staged.batches.findById(
          accountId,
          id,
        ) ?? stores.batches.findById(
          accountId,
          id,
        ),
      },
      webhooks: { liveOf: (accountIds) => stores.webhooks.liveOf(accountIds) },
      webhookDeliveries: {
        addMany: async (deliveries) => {
          const stored = new Set(stores.webhookDeliveries.rows.map((row) => row.id));

          if (deliveries.some((delivery) => stored.has(delivery.id))) {
            throw new Error('duplicate webhook delivery id');
          }

          await staged.webhookDeliveries.addMany(deliveries);
        },
      },
    };

    try {
      const result = await work(scope);

      for (const [
        key,
        message,
      ] of staged.messages.messages) {
        stores.messages.messages.set(
          key,
          message,
        );
      }

      for (const record of staged.idempotency.records.values()) {
        await stores.idempotency.save(record);
      }

      stores.outbox.entries.push(...staged.outbox.entries);
      stores.webhookDeliveries.rows.push(...staged.webhookDeliveries.rows);

      for (const [
        key,
        batch,
      ] of staged.batches.batches) {
        stores.batches.batches.set(
          key,
          batch,
        );
      }

      this.commits += 1;

      return result;
    } finally {
      stores.idempotency.releaseAll(owner);
    }
  }
}
