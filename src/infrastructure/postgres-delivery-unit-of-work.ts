import type pg from 'pg';
import type { DeliveryScope, DeliveryUnitOfWork, MessageKey } from '../application/ports.js';
import type { Channel } from '../domain/channel.js';
import { Message, type MessageSnapshot, type MessageStatus } from '../domain/message.js';
import type { Queryable } from './database.js';
import { runInTransaction } from './transaction.js';

/**
 * The message, locked until the transaction ends. Both key columns are given, so only the month's
 * partition is read.
 */
const LOAD_SQL = `
  SELECT id, account_id, channel, recipient, content, metadata, status, attempts, last_provider,
         provider_message_id, scheduled_at, created_at
    FROM messages
   WHERE id = $1 AND created_at = $2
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

/** A row of {@link LOAD_SQL}, as `pg` returns it. */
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
  created_at: Date;
}

/** The delivery scope of one transaction, on its client. */
class PostgresDeliveryScope implements DeliveryScope {
  readonly #client: Queryable;

  // How many of each message's events are stored, so a second save appends only the newer ones.
  readonly #savedEvents = new WeakMap<Message, number>();

  constructor(client: Queryable) {
    this.#client = client;
  }

  async load(key: MessageKey): Promise<Message | null> {
    const { rows: [row] } = await this.#client.query<MessageRow>(
      LOAD_SQL,
      [
        key.messageId,
        key.messageCreatedAt,
      ],
    );

    if (row === undefined) {
      return null;
    }

    return Message.restore({
      id: row.id,
      accountId: row.account_id,
      channel: row.channel,
      recipient: row.recipient,
      content: row.content,
      scheduledAt: row.scheduled_at,
      metadata: row.metadata,
      acceptedAt: row.created_at,
      status: row.status,
      attempts: row.attempts,
      lastProvider: row.last_provider,
      providerMessageId: row.provider_message_id,
    });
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
