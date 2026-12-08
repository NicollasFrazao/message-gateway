import type pg from 'pg';
import type { SubmissionScope, SubmissionUnitOfWork } from '../application/ports.js';
import { PostgresIdempotencyStore } from './postgres-idempotency-store.js';
import { PostgresMessageBatchRepository } from './postgres-message-batch-repository.js';
import { PostgresMessageRepository } from './postgres-message-repository.js';
import { PostgresOptOutRepository } from './postgres-opt-out-repository.js';
import { PostgresOutbox } from './postgres-outbox.js';

/**
 * Rolls the transaction back, and destroys the client instead of returning it to the pool when even
 * that fails, as a client in an unknown state must not serve another request.
 */
async function rollBack(client: pg.PoolClient): Promise<void> {
  try {
    await client.query('ROLLBACK');
    client.release();
  } catch (error) {
    client.release(error instanceof Error ? error : true);
  }
}

/**
 * A submission's transaction on a client of the pool: READ COMMITTED, with every repository of the
 * scope bound to that client.
 *
 * @remarks
 * READ COMMITTED on purpose: each statement sees what committed before it started, so after a
 * request takes an idempotency key's lock, its lookup sees the response a request that held the
 * lock before it committed. A snapshot taken earlier, as REPEATABLE READ takes it, could miss it.
 */
export class PostgresSubmissionUnitOfWork implements SubmissionUnitOfWork {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  /** {@inheritDoc SubmissionUnitOfWork.run} */
  async run<Result>(work: (scope: SubmissionScope) => Promise<Result>): Promise<Result> {
    const client = await this.#pool.connect();
    let result: Result;

    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');

      result = await work({
        messages: new PostgresMessageRepository(client),
        idempotency: new PostgresIdempotencyStore(client),
        outbox: new PostgresOutbox(client),
        optOuts: new PostgresOptOutRepository(client),
        batches: new PostgresMessageBatchRepository(client),
      });

      await client.query('COMMIT');
    } catch (error) {
      await rollBack(client);

      throw error;
    }

    client.release();

    return result;
  }
}
