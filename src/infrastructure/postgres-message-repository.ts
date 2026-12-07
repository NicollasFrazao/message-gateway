import type { MessageRepository, StoredMessage } from '../application/ports.js';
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

/** A row of `messages`, as `pg` returns it, with its events gathered as JSON. */
interface MessageRow {
  id: string;
  account_id: string;
  channel: Channel;
  recipient: string;
  content: StoredMessage['content'];
  metadata: Record<string, string>;
  status: MessageStatus;
  attempts: number;
  scheduled_at: Date | null;
  created_at: Date;
  events: EventJson[];
}

const INSERT_MESSAGE = `
  INSERT INTO messages (id, account_id, channel, recipient, content, metadata, status, attempts, last_provider, scheduled_at, created_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`;

const INSERT_EVENT = `
  INSERT INTO message_events (message_id, message_created_at, seq, type, at, attempt, provider, reason)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`;

/** The message and its events, oldest first, in one statement, so both come from one snapshot. */
const FIND_BY_ID = `
  SELECT m.id, m.account_id, m.channel, m.recipient, m.content, m.metadata, m.status, m.attempts,
         m.scheduled_at, m.created_at,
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

/** The read model of a row. */
function toStoredMessage(row: MessageRow): StoredMessage {
  return {
    id: row.id,
    accountId: row.account_id,
    channel: row.channel,
    recipient: row.recipient,
    content: row.content,
    metadata: row.metadata,
    status: row.status,
    attempts: row.attempts,
    scheduledAt: row.scheduled_at,
    createdAt: row.created_at,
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
}
