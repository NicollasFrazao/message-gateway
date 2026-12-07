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
  created_at: Date;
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
  m.scheduled_at, m.created_at`;

const INSERT_MESSAGE = `
  INSERT INTO messages (id, account_id, channel, recipient, content, metadata, status, attempts, last_provider, scheduled_at, created_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`;

const INSERT_EVENT = `
  INSERT INTO message_events (message_id, message_created_at, seq, type, at, attempt, provider, reason)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`;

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

/** The list read model of a row. */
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
    createdAt: row.created_at,
  };
}

/** The read model of a row with its events. */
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

  /** @param pool - The pool, or the client of the transaction the repository works in. */
  constructor(pool: Queryable) {
    this.#pool = pool;
  }

  /**
   * {@inheritDoc MessageRepository.insert}
   *
   * @remarks
   * The message and its events are separate statements; on a pool they are not atomic, so the
   * submission always calls this through its unit of work.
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
        message.acceptedAt,
      ],
    );

    for (const [
      index,
      event,
    ] of message.events.entries()) {
      await this.#pool.query(
        INSERT_EVENT,
        [
          message.id,
          message.acceptedAt,
          index + 1,
          event.type,
          event.at,
          event.attempt,
          event.provider,
          event.reason,
        ],
      );
    }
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
