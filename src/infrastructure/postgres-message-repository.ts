import type {
  MessageEventListQuery,
  MessageListQuery,
  MessageRepository,
  MessageSummary,
  StoredMessage,
  StoredMessageEvent,
} from '../application/ports.js';
import type { Channel } from '../domain/channel.js';
import type { Message, MessageEvent, MessageStatus } from '../domain/message.js';
import type { Queryable } from './database.js';

/** An event as `json_agg` returns it: timestamps as text. */
interface EventJson {
  type: MessageStatus;
  at: string;
  attempt: number | null;
  provider: string | null;
  reason: string | null;
}

/** A row of `messages`, as `pg` returns it. */
interface MessageSummaryRow {
  id: string;
  account_id: string;
  batch_id: string | null;
  channel: Channel;
  recipient: string;
  content: StoredMessage['content'];
  metadata: Record<string, string>;
  status: MessageStatus;
  attempts: number;
  scheduled_at: Date | null;
  expires_at: Date | null;
  created_at: Date;
  webhook_ids: string[] | null;
}

/** A row of `messages` with its events gathered as JSON. */
interface MessageRow extends MessageSummaryRow {
  events: EventJson[];
}

/**
 * A row of the events query: the message's id when the account has it, and one of its events, or
 * `null`s when it has none in the page.
 */
interface EventRow {
  seq: number | null;
  type: MessageStatus | null;
  at: Date | null;
  attempt: number | null;
  provider: string | null;
  reason: string | null;
}

/** The columns of a message, without its events, prefixed with the alias `m`. */
const SUMMARY_COLUMNS = `
  m.id, m.account_id, m.batch_id, m.channel, m.recipient, m.content, m.metadata, m.status, m.attempts,
  m.scheduled_at, m.expires_at, m.created_at, m.webhook_ids`;

const INSERT_MESSAGE = `
  INSERT INTO messages (id, account_id, channel, recipient, content, metadata, status, attempts, last_provider, scheduled_at, expires_at, created_at, webhook_ids)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::text[])`;

/**
 * Many messages of one batch in one statement: each column is an array, and `unnest` turns the arrays
 * into rows. The batch id is the same for every row.
 *
 * The webhook ids travel as one JSON array per message, or `NULL`: a `text[][]` would have to be
 * rectangular, and the lists of a batch differ in length. Each one is turned back into a `text[]` in
 * the order it was written.
 */
const INSERT_MESSAGES = `
  INSERT INTO messages (id, account_id, batch_id, channel, recipient, content, metadata, status, attempts, last_provider, scheduled_at, expires_at, created_at, webhook_ids)
  SELECT m.id, m.account_id, $3, m.channel, m.recipient, m.content, m.metadata, m.status, m.attempts, m.last_provider, m.scheduled_at, m.expires_at, m.created_at,
         CASE WHEN m.webhook_ids IS NULL THEN NULL
              ELSE ARRAY(SELECT item.id
                           FROM jsonb_array_elements_text(m.webhook_ids) WITH ORDINALITY AS item(id, position)
                          ORDER BY item.position)
         END
    FROM unnest($1::text[], $2::text[], $4::text[], $5::text[], $6::jsonb[], $7::jsonb[], $8::text[], $9::integer[], $10::text[], $11::timestamptz[], $12::timestamptz[], $13::timestamptz[], $14::jsonb[])
      AS m(id, account_id, channel, recipient, content, metadata, status, attempts, last_provider, scheduled_at, expires_at, created_at, webhook_ids)`;

/** The events of one message or many in one statement, as for {@link INSERT_MESSAGES}. */
const INSERT_EVENTS = `
  INSERT INTO message_events (message_id, message_created_at, seq, type, at, attempt, provider, reason)
  SELECT *
    FROM unnest($1::text[], $2::timestamptz[], $3::integer[], $4::text[], $5::timestamptz[], $6::integer[], $7::text[], $8::text[])`;

/** The message and its events, oldest first, in one statement, so both come from one snapshot. */
const FIND_BY_ID = `
  SELECT ${SUMMARY_COLUMNS},
         COALESCE(
           (SELECT json_agg(json_build_object(
                     'type', e.type, 'at', e.at, 'attempt', e.attempt, 'provider', e.provider, 'reason', e.reason
                   ) ORDER BY e.seq)
              FROM message_events e
             WHERE e.message_id = m.id AND e.message_created_at = m.created_at),
           '[]'::json
         ) AS events
    FROM messages m
   WHERE m.id = $1 AND m.account_id = $2`;

/**
 * A page of the events of the account's message, oldest first. The message is the outer row, so an
 * account without it gets no row at all, and a message without events in the page gets one row of
 * `NULL`s.
 */
const LIST_EVENTS = `
  SELECT e.seq, e.type, e.at, e.attempt, e.provider, e.reason
    FROM messages m
    LEFT JOIN LATERAL (
      SELECT seq, type, at, attempt, provider, reason
        FROM message_events
       WHERE message_id = m.id AND message_created_at = m.created_at
         AND ($3::integer IS NULL OR seq > $3)
       ORDER BY seq
       LIMIT $4
    ) e ON true
   WHERE m.id = $1 AND m.account_id = $2
   ORDER BY e.seq`;

/**
 * A page of the account's messages, newest first, in the order of the index on
 * (account_id, created_at DESC, id DESC). A missing filter or cursor is a NULL parameter that turns
 * its condition off, so one statement serves every combination.
 */
const LIST = `
  SELECT ${SUMMARY_COLUMNS}
    FROM messages m
   WHERE m.account_id = $1
     AND ($2::text IS NULL OR m.status = $2)
     AND ($3::text IS NULL OR m.channel = $3)
     AND ($4::text IS NULL OR m.batch_id = $4)
     AND ($5::timestamptz IS NULL OR m.created_at >= $5)
     AND ($6::timestamptz IS NULL OR m.created_at < $6)
     AND ($7::timestamptz IS NULL OR (m.created_at, m.id) < ($7, $8::text))
   ORDER BY m.created_at DESC, m.id DESC
   LIMIT $9`;

/** Maps a row to its list read model. */
function toMessageSummary(row: MessageSummaryRow): MessageSummary {
  return {
    id: row.id,
    accountId: row.account_id,
    batchId: row.batch_id,
    channel: row.channel,
    recipient: row.recipient,
    content: row.content,
    metadata: row.metadata,
    status: row.status,
    attempts: row.attempts,
    scheduledAt: row.scheduled_at,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    webhookIds: row.webhook_ids,
  };
}

/** Maps a row with its events to its read model. */
function toStoredMessage(row: MessageRow): StoredMessage {
  return {
    ...toMessageSummary(row),
    events: row.events.map((event): MessageEvent => ({
      type: event.type,
      at: new Date(event.at),
      attempt: event.attempt,
      provider: event.provider,
      reason: event.reason,
    })),
  };
}

/** Messages in the `messages` table, and their events in `message_events`. */
export class PostgresMessageRepository implements MessageRepository {
  readonly #pool: Queryable;

  /**
   * Creates a repository that reads and writes through `pool`.
   *
   * @param pool - The pool, or the client of the transaction the repository works in.
   */
  constructor(pool: Queryable) {
    this.#pool = pool;
  }

  /**
   * {@inheritDoc MessageRepository.insert}
   *
   * @remarks
   * Two statements, one per table, whatever the number of events. On a pool they are not atomic, so
   * the submission always calls this through its unit of work.
   */
  async insert(message: Message): Promise<void> {
    await this.#pool.query(
      INSERT_MESSAGE,
      [
        message.id,
        message.accountId,
        message.channel,
        message.recipient.value,
        JSON.stringify(message.content),
        JSON.stringify(message.metadata),
        message.status,
        message.attempts,
        message.lastProvider,
        message.scheduledAt,
        message.expiresAt,
        message.acceptedAt,
        message.webhookIds,
      ],
    );

    await this.#insertEvents([message]);
  }

  /**
   * {@inheritDoc MessageRepository.insertMany}
   *
   * @remarks
   * Two statements, one per table, whatever the number of messages; nothing is written when there are
   * none. As for {@link PostgresMessageRepository.insert}, they are atomic only in a transaction.
   */
  async insertMany(
    messages: readonly Message[],
    batchId: string | null,
  ): Promise<void> {
    if (messages.length === 0) {
      return;
    }

    await this.#pool.query(
      INSERT_MESSAGES,
      [
        messages.map((message) => message.id),
        messages.map((message) => message.accountId),
        batchId,
        messages.map((message) => message.channel),
        messages.map((message) => message.recipient.value),
        messages.map((message) => JSON.stringify(message.content)),
        messages.map((message) => JSON.stringify(message.metadata)),
        messages.map((message) => message.status),
        messages.map((message) => message.attempts),
        messages.map((message) => message.lastProvider),
        messages.map((message) => message.scheduledAt),
        messages.map((message) => message.expiresAt),
        messages.map((message) => message.acceptedAt),
        messages.map((message) => (message.webhookIds === null ? null : JSON.stringify(message.webhookIds))),
      ],
    );

    await this.#insertEvents(messages);
  }

  // The events of every message of `messages`, numbered from 1 within each, in one statement.
  async #insertEvents(messages: readonly Message[]): Promise<void> {
    const events = messages.flatMap((message) => message.events.map((
      event,
      index,
    ) => ({
      message,
      event,
      seq: index + 1,
    })));

    await this.#pool.query(
      INSERT_EVENTS,
      [
        events.map((row) => row.message.id),
        events.map((row) => row.message.acceptedAt),
        events.map((row) => row.seq),
        events.map((row) => row.event.type),
        events.map((row) => row.event.at),
        events.map((row) => row.event.attempt),
        events.map((row) => row.event.provider),
        events.map((row) => row.event.reason),
      ],
    );
  }

  /** {@inheritDoc MessageRepository.findById} */
  async findById(
    accountId: string,
    id: string,
  ): Promise<StoredMessage | null> {
    const { rows: [row] } = await this.#pool.query<MessageRow>(
      FIND_BY_ID,
      [
        id,
        accountId,
      ],
    );

    return row === undefined ? null : toStoredMessage(row);
  }

  /** {@inheritDoc MessageRepository.listEvents} */
  async listEvents(
    accountId: string,
    messageId: string,
    query: MessageEventListQuery,
  ): Promise<StoredMessageEvent[] | null> {
    const { rows } = await this.#pool.query<EventRow>(
      LIST_EVENTS,
      [
        messageId,
        accountId,
        query.after ?? null,
        query.limit,
      ],
    );

    if (rows.length === 0) {
      return null;
    }

    return rows.flatMap((row): StoredMessageEvent[] => row.seq === null
      || row.type === null
      || row.at === null
      ? []
      : [
          {
            seq: row.seq,
            type: row.type,
            at: row.at,
            attempt: row.attempt,
            provider: row.provider,
            reason: row.reason,
          },
        ]);
  }

  /** {@inheritDoc MessageRepository.list} */
  async list(query: MessageListQuery): Promise<MessageSummary[]> {
    const { rows } = await this.#pool.query<MessageSummaryRow>(
      LIST,
      [
        query.accountId,
        query.status ?? null,
        query.channel ?? null,
        query.batchId ?? null,
        query.createdFrom ?? null,
        query.createdTo ?? null,
        query.before?.createdAt ?? null,
        query.before?.id ?? null,
        query.limit,
      ],
    );

    return rows.map(toMessageSummary);
  }
}
