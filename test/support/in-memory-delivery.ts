import type { DeliveryScope, DeliveryUnitOfWork, MessageKey } from '../../src/application/ports.js';
import { Message, type MessageEvent, type MessageSnapshot } from '../../src/domain/message.js';
import { InMemoryWebhookRepository } from './in-memory-repositories.js';
import { InMemoryWebhookDeliveries } from './in-memory-webhook-deliveries.js';

/** A message as the in-memory store keeps it: what `restore` needs, and every event, oldest first. */
export interface DeliveryRecord {
  readonly snapshot: MessageSnapshot;
  readonly events: readonly MessageEvent[];
}

/** The key of a message, as the table's primary key makes it: id and creation time. */
function keyOf(key: MessageKey): string {
  return `${key.messageId}@${key.messageCreatedAt.toISOString()}`;
}

/** The key of a loaded message. */
function keyOfMessage(message: Message): string {
  return keyOf({
    messageId: message.id,
    messageCreatedAt: message.acceptedAt,
  });
}

/** The snapshot of `message`, as the store would give it back. */
function snapshotOf(message: Message): MessageSnapshot {
  return {
    id: message.id,
    accountId: message.accountId,
    channel: message.channel,
    recipient: message.recipient.value,
    content: message.content,
    scheduledAt: message.scheduledAt,
    expiresAt: message.expiresAt,
    metadata: message.metadata,
    webhookIds: message.webhookIds,
    acceptedAt: message.acceptedAt,
    status: message.status,
    attempts: message.attempts,
    lastProvider: message.lastProvider,
    providerMessageId: message.providerMessageId,
  };
}

/** The webhook stores a delivery unit of work reads and commits into; each is new when left out. */
export interface InMemoryDeliveryWebhookStores {
  readonly webhooks?: InMemoryWebhookRepository;
  readonly webhookDeliveries?: InMemoryWebhookDeliveries;
}

/**
 * Messages in a `Map`, changed only by runs that resolve: a run's saves are staged and applied when
 * it resolves, and dropped when it throws. Runs take turns, as the row lock makes deliveries of one
 * message take turns in PostgreSQL.
 */
export class InMemoryDeliveryUnitOfWork implements DeliveryUnitOfWork {
  /** Every stored message, by id and creation time. */
  readonly records = new Map<string, DeliveryRecord>();

  /** The webhooks the scope reads the live ones of. */
  readonly webhooks: InMemoryWebhookRepository;

  /** The deliveries committed runs wrote. */
  readonly webhookDeliveries: InMemoryWebhookDeliveries;

  /** How many runs committed. */
  commits = 0;

  #turn: Promise<unknown> = Promise.resolve();

  constructor(stores: InMemoryDeliveryWebhookStores = {}) {
    this.webhooks = stores.webhooks ?? new InMemoryWebhookRepository();
    this.webhookDeliveries = stores.webhookDeliveries ?? new InMemoryWebhookDeliveries();
  }

  /** Stores a new message, with every event it recorded. */
  add(message: Message): void {
    this.records.set(
      keyOfMessage(message),
      {
        snapshot: snapshotOf(message),
        events: message.events,
      },
    );
  }

  /** The stored message with this id, whatever its creation time. */
  find(messageId: string): DeliveryRecord | undefined {
    return [...this.records.values()].find((record) => record.snapshot.id === messageId);
  }

  /** {@inheritDoc DeliveryUnitOfWork.run} */
  run<Result>(work: (scope: DeliveryScope) => Promise<Result>): Promise<Result> {
    const result = this.#turn.then(async () => this.#runNow(work));

    this.#turn = result.catch(() => undefined);

    return result;
  }

  async #runNow<Result>(work: (scope: DeliveryScope) => Promise<Result>): Promise<Result> {
    const staged = new Map<string, DeliveryRecord>();
    const stagedDeliveries = new InMemoryWebhookDeliveries();
    const saved = new WeakMap<Message, number>();

    const read = (key: string): DeliveryRecord | undefined => staged.get(key) ?? this.records.get(key);

    const stage = (message: Message): void => {
      const key = keyOfMessage(message);
      const record = read(key);

      if (record === undefined) {
        throw new Error(`no message ${message.id}`);
      }

      staged.set(
        key,
        {
          snapshot: snapshotOf(message),
          events: [
            ...record.events,
            ...message.events.slice(saved.get(message) ?? 0),
          ],
        },
      );

      saved.set(
        message,
        message.events.length,
      );
    };

    const scope: DeliveryScope = {
      load: (key) => {
        const record = read(keyOf(key));

        return Promise.resolve(record === undefined ? null : Message.restore(record.snapshot));
      },
      loadByProviderMessage: (key) => {
        const keys = new Set([
          ...this.records.keys(),
          ...staged.keys(),
        ]);

        const newest = [...keys]
          .map((stored) => read(stored)?.snapshot)
          .filter((snapshot): snapshot is MessageSnapshot => snapshot?.lastProvider === key.provider
            && snapshot.providerMessageId === key.providerMessageId)
          .toSorted((
            left,
            right,
          ) => right.acceptedAt.getTime() - left.acceptedAt.getTime())[0];

        return Promise.resolve(newest === undefined ? null : Message.restore(newest));
      },
      loadMany: (keys) => Promise.resolve(keys.map((key) => {
        const record = read(keyOf(key));

        return record === undefined ? null : Message.restore(record.snapshot);
      })),
      // A throw in the executor rejects, as the store rejects a save of a message it does not have.
      save: (message) => new Promise((resolve) => {
        stage(message);
        resolve();
      }),
      saveMany: (messages) => new Promise((resolve) => {
        for (const message of messages) {
          stage(message);
        }

        resolve();
      }),
      webhooks: { liveOf: (accountIds) => this.webhooks.liveOf(accountIds) },
      webhookDeliveries: {
        addMany: async (deliveries) => {
          const stored = new Set(this.webhookDeliveries.rows.map((row) => row.id));

          if (deliveries.some((delivery) => stored.has(delivery.id))) {
            throw new Error('duplicate webhook delivery id');
          }

          await stagedDeliveries.addMany(deliveries);
        },
      },
    };

    const result = await work(scope);

    for (const [
      key,
      record,
    ] of staged) {
      this.records.set(
        key,
        record,
      );
    }

    this.webhookDeliveries.rows.push(...stagedDeliveries.rows);
    this.commits += 1;

    return result;
  }
}
