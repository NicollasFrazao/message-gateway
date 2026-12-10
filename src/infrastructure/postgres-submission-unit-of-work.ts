import type pg from 'pg';
import type { SubmissionScope, SubmissionUnitOfWork } from '../application/ports.js';
import { PostgresIdempotencyStore } from './postgres-idempotency-store.js';
import { PostgresMessageBatchRepository } from './postgres-message-batch-repository.js';
import { PostgresMessageRepository } from './postgres-message-repository.js';
import { PostgresOptOutRepository } from './postgres-opt-out-repository.js';
import { PostgresOutbox } from './postgres-outbox.js';
import { PostgresLiveWebhookReader, PostgresWebhookDeliveryWriter } from './postgres-webhook-deliveries.js';
import { runInTransaction } from './transaction.js';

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
  run<Result>(work: (scope: SubmissionScope) => Promise<Result>): Promise<Result> {
    return runInTransaction(
      this.#pool,
      async (client) => work({
        messages: new PostgresMessageRepository(client),
        idempotency: new PostgresIdempotencyStore(client),
        outbox: new PostgresOutbox(client),
        optOuts: new PostgresOptOutRepository(client),
        batches: new PostgresMessageBatchRepository(client),
        webhooks: new PostgresLiveWebhookReader(client),
        webhookDeliveries: new PostgresWebhookDeliveryWriter(client),
      }),
    );
  }
}
