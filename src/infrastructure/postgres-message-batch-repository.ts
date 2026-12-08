import type { MessageBatchRepository, StoredMessageBatch } from '../application/ports.js';
import type { BatchItemResult, MessageBatch } from '../domain/message-batch.js';
import type { Queryable } from './database.js';

/** A row of `message_batches`, as `pg` returns it. */
interface MessageBatchRow {
  id: string;
  account_id: string;
  item_count: number;
  accepted_count: number;
  replayed_count: number;
  rejected_count: number;
  invalid_count: number;
  results: BatchItemResult[];
  created_at: Date;
}

const COLUMNS = 'id, account_id, item_count, accepted_count, replayed_count, rejected_count, invalid_count, results, created_at';

/** Maps a row to its read model. */
function toStoredBatch(row: MessageBatchRow): StoredMessageBatch {
  return {
    id: row.id,
    accountId: row.account_id,
    createdAt: row.created_at,
    itemCount: row.item_count,
    counts: {
      accepted: row.accepted_count,
      replayed: row.replayed_count,
      rejected: row.rejected_count,
      invalid: row.invalid_count,
    },
    results: row.results,
  };
}

/** Message batches in the `message_batches` table, with their results as `jsonb`. */
export class PostgresMessageBatchRepository implements MessageBatchRepository {
  readonly #pool: Queryable;

  /**
   * Creates a repository that reads and writes through `pool`.
   *
   * @param pool - The pool, or the client of the transaction the repository works in.
   */
  constructor(pool: Queryable) {
    this.#pool = pool;
  }

  /** {@inheritDoc MessageBatchRepository.insert} */
  async insert(batch: MessageBatch): Promise<void> {
    await this.#pool.query(
      `INSERT INTO message_batches (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        batch.id,
        batch.accountId,
        batch.itemCount,
        batch.counts.accepted,
        batch.counts.replayed,
        batch.counts.rejected,
        batch.counts.invalid,
        JSON.stringify(batch.results),
        batch.createdAt,
      ],
    );
  }

  /** {@inheritDoc MessageBatchRepository.findById} */
  async findById(
    accountId: string,
    id: string,
  ): Promise<StoredMessageBatch | null> {
    const { rows: [row] } = await this.#pool.query<MessageBatchRow>(
      `SELECT ${COLUMNS} FROM message_batches WHERE id = $1 AND account_id = $2`,
      [
        id,
        accountId,
      ],
    );

    return row === undefined ? null : toStoredBatch(row);
  }
}
