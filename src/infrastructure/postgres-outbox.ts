import type { Outbox, OutboxEntry } from '../application/ports.js';
import type { Queryable } from './database.js';

/** The `outbox` table, as the submission writes it. */
export class PostgresOutbox implements Outbox {
  readonly #pool: Queryable;

  /**
   * Creates an outbox that writes through `pool`.
   *
   * @param pool - The pool, or the client of the transaction the outbox is written in.
   */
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

  /** {@inheritDoc Outbox.addMany} */
  async addMany(entries: readonly OutboxEntry[]): Promise<void> {
    if (entries.length === 0) {
      return;
    }

    await this.#pool.query(
      `INSERT INTO outbox (message_id, message_created_at, partition_key, available_at)
       SELECT * FROM unnest($1::text[], $2::timestamptz[], $3::text[], $4::timestamptz[])`,
      [
        entries.map((entry) => entry.messageId),
        entries.map((entry) => entry.messageCreatedAt),
        entries.map((entry) => entry.partitionKey),
        entries.map((entry) => entry.availableAt),
      ],
    );
  }
}
