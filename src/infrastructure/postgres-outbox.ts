import type { Outbox, OutboxEntry } from '../application/ports.js';
import type { Queryable } from './database.js';

/** The `outbox` table, as the submission writes it. */
export class PostgresOutbox implements Outbox {
  readonly #pool: Queryable;

  /** @param pool - The pool, or the client of the transaction the outbox is written in. */
  constructor(pool: Queryable) {
    this.#pool = pool;
  }

  /** {@inheritDoc Outbox.add} */
  async add(entry: OutboxEntry): Promise<void> {
    await this.#pool.query(
      'INSERT INTO outbox (message_id, message_created_at, partition_key, available_at) VALUES ($1, $2, $3, $4)',
      [
        entry.messageId,
        entry.messageCreatedAt,
        entry.partitionKey,
        entry.availableAt,
      ],
    );
  }
}
