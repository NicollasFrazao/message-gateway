import type pg from 'pg';
import type { DeliveryScope, DeliveryUnitOfWork, MessageKey, ProviderMessageKey } from '../application/ports.js';
import type { Channel } from '../domain/channel.js';
import { Message, type MessageSnapshot, type MessageStatus } from '../domain/message.js';
import type { Queryable } from './database.js';
import { PostgresLiveWebhookReader, PostgresWebhookDeliveryWriter } from './postgres-webhook-deliveries.js';
import { runInTransaction } from './transaction.js';

/**
 * The message, locked until the transaction ends. Both key columns are given, so only the month's
 * partition is read.
 */
const LOAD_SQL = `
  SELECT id, account_id, channel, recipient, content, metadata, status, attempts, last_provider,
         provider_message_id, scheduled_at, expires_at, created_at, webhook_ids
    FROM messages
   WHERE id = $1 AND created_at = $2
     FOR UPDATE`;

/**
 * The messages of a claimed batch, locked until the transaction ends. The rows are locked in the order
 * of the `ORDER BY`, so two transactions that load overlapping batches lock their common rows in the
 * same order, and one waits for the other instead of deadlocking (ADR 0015).
 */
const LOAD_MANY_SQL = `
  SELECT id, account_id, channel, recipient, content, metadata, status, attempts, last_provider,
         provider_message_id, scheduled_at, expires_at, created_at, webhook_ids
    FROM messages
   WHERE (id, created_at) IN (SELECT * FROM unnest($1::text[], $2::timestamptz[]))
   ORDER BY id, created_at
     FOR UPDATE`;

/**
 * The message a provider names by its own id, locked until the transaction ends. The key has no
 * partition column, so every month's `messages_provider_message` is probed; the newest match wins.
 */
const LOAD_BY_PROVIDER_MESSAGE_SQL = `
  SELECT id, account_id, channel, recipient, content, metadata, status, attempts, last_provider,
         provider_message_id, scheduled_at, expires_at, created_at, webhook_ids
    FROM messages
   WHERE last_provider = $1 AND provider_message_id = $2
   ORDER BY created_at DESC
   LIMIT 1
     FOR UPDATE`;

const UPDATE_SQL = `
  UPDATE messages
     SET status = $3, attempts = $4, last_provider = $5, provider_message_id = $6
   WHERE id = $1 AND created_at = $2`;

/**
 * The new events, numbered after the last stored one, in one statement. The message's row lock,
 * taken by {@link LOAD_SQL}, keeps two deliveries from numbering at once.
 */
const APPEND_EVENTS_SQL = `
  INSERT INTO message_events (message_id, message_created_at, seq, type, at, attempt, provider, reason)
  SELECT $1, $2, last.seq + event.position, event.type, event.at, event.attempt, event.provider, event.reason
    FROM unnest($3::text[], $4::timestamptz[], $5::integer[], $6::text[], $7::text[])
           WITH ORDINALITY AS event(type, at, attempt, provider, reason, position)
   CROSS JOIN (
     SELECT COALESCE(max(seq), 0) AS seq
       FROM message_events
      WHERE message_id = $1 AND message_created_at = $2
   ) last`;

/** The messages of a batch, in one statement: one row of the arrays per message. */
const UPDATE_MANY_SQL = `
  UPDATE messages
     SET status = saved.status, attempts = saved.attempts, last_provider = saved.last_provider,
         provider_message_id = saved.provider_message_id
    FROM unnest($1::text[], $2::timestamptz[], $3::text[], $4::integer[], $5::text[], $6::text[])
           AS saved(id, created_at, status, attempts, last_provider, provider_message_id)
   WHERE messages.id = saved.id AND messages.created_at = saved.created_at`;

/**
 * The new events of a batch's messages, in one statement: each message's events are numbered after its
 * own last stored one, through a join on the stored maximum per message. The messages' row locks,
 * taken by {@link LOAD_MANY_SQL} or {@link LOAD_SQL}, keep two deliveries from numbering at once.
 */
const APPEND_MANY_EVENTS_SQL = `
  INSERT INTO message_events (message_id, message_created_at, seq, type, at, attempt, provider, reason)
  SELECT event.message_id, event.message_created_at, COALESCE(last.seq, 0) + event.position,
         event.type, event.at, event.attempt, event.provider, event.reason
    FROM unnest($1::text[], $2::timestamptz[], $3::integer[], $4::text[], $5::timestamptz[],
                $6::integer[], $7::text[], $8::text[])
           AS event(message_id, message_created_at, position, type, at, attempt, provider, reason)
    LEFT JOIN (
      SELECT message_id, message_created_at, max(seq) AS seq
        FROM message_events
       WHERE (message_id, message_created_at) IN (SELECT * FROM unnest($1::text[], $2::timestamptz[]))
       GROUP BY message_id, message_created_at
    ) last
      ON last.message_id = event.message_id AND last.message_created_at = event.message_created_at`;

/** A row of {@link LOAD_SQL} or {@link LOAD_BY_PROVIDER_MESSAGE_SQL}, as `pg` returns it. */
interface MessageRow {
  id: string;
  account_id: string;
  channel: Channel;
  recipient: string;
  content: MessageSnapshot['content'];
  metadata: Record<string, string>;
  status: MessageStatus;
  attempts: number;
  last_provider: string | null;
  provider_message_id: string | null;
  scheduled_at: Date | null;
  expires_at: Date | null;
  created_at: Date;
  webhook_ids: string[] | null;
}

/** Rebuilds the message of a row. */
function restore(row: MessageRow): Message {
  return Message.restore({
    id: row.id,
    accountId: row.account_id,
    channel: row.channel,
    recipient: row.recipient,
    content: row.content,
    scheduledAt: row.scheduled_at,
    expiresAt: row.expires_at,
    metadata: row.metadata,
    webhookIds: row.webhook_ids,
    acceptedAt: row.created_at,
    status: row.status,
    attempts: row.attempts,
    lastProvider: row.last_provider,
    providerMessageId: row.provider_message_id,
  });
}

/** Builds a message's key as a string, to match the rows of {@link LOAD_MANY_SQL} back to their keys. */
function storedKey(
  id: string,
  createdAt: Date,
): string {
  return `${id}@${createdAt.toISOString()}`;
}

/** The delivery scope of one transaction, on its client. */
class PostgresDeliveryScope implements DeliveryScope {
  readonly #client: Queryable;

  // How many of each message's events are stored, so a second save appends only the newer ones.
  readonly #savedEvents = new WeakMap<Message, number>();

  readonly webhooks: PostgresLiveWebhookReader;

  readonly webhookDeliveries: PostgresWebhookDeliveryWriter;

  constructor(client: Queryable) {
    this.#client = client;
    this.webhooks = new PostgresLiveWebhookReader(client);
    this.webhookDeliveries = new PostgresWebhookDeliveryWriter(client);
  }

  async load(key: MessageKey): Promise<Message | null> {
    const { rows: [row] } = await this.#client.query<MessageRow>(
      LOAD_SQL,
      [
        key.messageId,
        key.messageCreatedAt,
      ],
    );

    return row === undefined ? null : restore(row);
  }

  async loadMany(keys: readonly MessageKey[]): Promise<(Message | null)[]> {
    if (keys.length === 0) {
      return [];
    }

    const { rows } = await this.#client.query<MessageRow>(
      LOAD_MANY_SQL,
      [
        keys.map((key) => key.messageId),
        keys.map((key) => key.messageCreatedAt),
      ],
    );

    const loaded = new Map(rows.map((row) => [
      storedKey(
        row.id,
        row.created_at,
      ),
      restore(row),
    ]));

    return keys.map((key) => loaded.get(storedKey(
      key.messageId,
      key.messageCreatedAt,
    )) ?? null);
  }

  async saveMany(messages: readonly Message[]): Promise<void> {
    if (messages.length === 0) {
      return;
    }

    await this.#client.query(
      UPDATE_MANY_SQL,
      [
        messages.map((message) => message.id),
        messages.map((message) => message.acceptedAt),
        messages.map((message) => message.status),
        messages.map((message) => message.attempts),
        messages.map((message) => message.lastProvider),
        messages.map((message) => message.providerMessageId),
      ],
    );

    const events = messages.flatMap((message) => message.events
      .slice(this.#savedEvents.get(message) ?? 0)
      .map((
        event,
        index,
      ) => ({
        message,
        position: index + 1,
        event,
      })));

    if (events.length > 0) {
      await this.#client.query(
        APPEND_MANY_EVENTS_SQL,
        [
          events.map(({ message }) => message.id),
          events.map(({ message }) => message.acceptedAt),
          events.map(({ position }) => position),
          events.map(({ event }) => event.type),
          events.map(({ event }) => event.at),
          events.map(({ event }) => event.attempt),
          events.map(({ event }) => event.provider),
          events.map(({ event }) => event.reason),
        ],
      );
    }

    for (const message of messages) {
      this.#savedEvents.set(
        message,
        message.events.length,
      );
    }
  }

  async loadByProviderMessage(key: ProviderMessageKey): Promise<Message | null> {
    const { rows: [row] } = await this.#client.query<MessageRow>(
      LOAD_BY_PROVIDER_MESSAGE_SQL,
      [
        key.provider,
        key.providerMessageId,
      ],
    );

    return row === undefined ? null : restore(row);
  }

  async save(message: Message): Promise<void> {
    await this.#client.query(
      UPDATE_SQL,
      [
        message.id,
        message.acceptedAt,
        message.status,
        message.attempts,
        message.lastProvider,
        message.providerMessageId,
      ],
    );

    const events = message.events.slice(this.#savedEvents.get(message) ?? 0);

    if (events.length === 0) {
      return;
    }

    await this.#client.query(
      APPEND_EVENTS_SQL,
      [
        message.id,
        message.acceptedAt,
        events.map((event) => event.type),
        events.map((event) => event.at),
        events.map((event) => event.attempt),
        events.map((event) => event.provider),
        events.map((event) => event.reason),
      ],
    );

    this.#savedEvents.set(
      message,
      message.events.length,
    );
  }
}

/**
 * A delivery step's transaction on a client of the pool: READ COMMITTED, the message locked with
 * `FOR UPDATE` from its load to the commit.
 *
 * @remarks
 * The lock serialises two consumers that hold the same message after a lease ended, so each sees what
 * the other committed. The transaction lasts a few statements and never the provider call, so a
 * handler holds a connection only briefly, and PgBouncer in transaction mode can carry it.
 */
export class PostgresDeliveryUnitOfWork implements DeliveryUnitOfWork {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  /** {@inheritDoc DeliveryUnitOfWork.run} */
  run<Result>(work: (scope: DeliveryScope) => Promise<Result>): Promise<Result> {
    return runInTransaction(
      this.#pool,
      async (client) => work(new PostgresDeliveryScope(client)),
    );
  }
}
