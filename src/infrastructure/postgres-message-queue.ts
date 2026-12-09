import type {
  Clock,
  ConsumeOptions,
  ConsumeSummary,
  DeliveryHandler,
  MessageQueue,
  QueueSnapshot,
  Timer,
} from '../application/ports.js';
import type { Queryable } from './database.js';
import type { ClaimRequest, LeasedDelivery, LeaseStore, LeaseTiming } from './lease-consumer.js';
import { consumeLeases } from './lease-consumer.js';
import { PostgresQueueStats } from './postgres-queue-stats.js';

/**
 * Claims the due rows whose lease is absent or over, earliest first, in one statement: the rows are
 * locked with `SKIP LOCKED`, so concurrent claims never wait on nor take each other's rows, and each
 * gets a new fencing token. One autocommitted statement holds no lock past itself, which PgBouncer in
 * transaction mode requires. The scan walks `outbox_available_at`.
 */
const CLAIM_SQL = `
  WITH due AS (
    SELECT message_id, message_created_at
      FROM outbox
     WHERE available_at <= $1
       AND (locked_until IS NULL OR locked_until <= $1)
     ORDER BY available_at
     LIMIT $2
       FOR UPDATE SKIP LOCKED
  )
  UPDATE outbox
     SET locked_until = $3,
         claim_token = gen_random_uuid()
    FROM due
   WHERE outbox.message_id = due.message_id
     AND outbox.message_created_at = due.message_created_at
  RETURNING outbox.message_id, outbox.message_created_at, outbox.partition_key, outbox.attempts,
            outbox.locked_until, outbox.claim_token::text AS claim_token`;

/** The row of a claim, and only while its token is the one claimed with. */
const CLAIMED_ROW = 'message_id = $1 AND message_created_at = $2 AND claim_token = $3';

const ACK_SQL = `DELETE FROM outbox WHERE ${CLAIMED_ROW}`;

const RETRY_SQL = `
  UPDATE outbox
     SET available_at = $4, attempts = attempts + 1, locked_until = NULL, claim_token = NULL
   WHERE ${CLAIMED_ROW}`;

/** Ends a claim; the row is due at `$4` when it is given, and stays due as it was when it is null. */
const RELEASE_SQL = `
  UPDATE outbox
     SET available_at = COALESCE($4::timestamptz, available_at), locked_until = NULL, claim_token = NULL
   WHERE ${CLAIMED_ROW}`;

/** A claimed row, as {@link CLAIM_SQL} returns it. */
interface ClaimedRow {
  message_id: string;
  message_created_at: Date;
  partition_key: string;
  attempts: number;
  locked_until: Date;
  claim_token: string;
}

/** What a {@link PostgresMessageQueue} runs on, besides the pool. */
export interface PostgresMessageQueueOptions extends LeaseTiming {
  /** What leases and the due time of rows are measured on. */
  readonly clock: Clock;
  /** What idle polls and the shutdown deadline wait on. */
  readonly timer: Timer;
}

/** The `outbox` table as the drain consumes it, under leases fenced by a claim token (ADR 0007). */
export class PostgresMessageQueue implements MessageQueue {
  readonly #pool: Queryable;

  readonly #options: PostgresMessageQueueOptions;

  readonly #stats: PostgresQueueStats;

  /**
   * Creates a queue over the outbox of `pool`.
   *
   * @param pool - The pool; each claim and each verdict is one statement on it.
   * @param options - The clock, the timer, the lease and the waits.
   */
  constructor(
    pool: Queryable,
    options: PostgresMessageQueueOptions,
  ) {
    this.#pool = pool;
    this.#options = options;

    this.#stats = new PostgresQueueStats(
      pool,
      options.clock,
    );
  }

  /** {@inheritDoc MessageQueue.consume} */
  consume(
    handler: DeliveryHandler,
    options: ConsumeOptions,
  ): Promise<ConsumeSummary> {
    return consumeLeases(
      {
        store: this.#store(),
        clock: this.#options.clock,
        timer: this.#options.timer,
        timing: this.#options,
      },
      handler,
      options,
    );
  }

  /** {@inheritDoc MessageQueue.stats} */
  stats(): Promise<QueueSnapshot> {
    return this.#stats.snapshot();
  }

  #store(): LeaseStore {
    const pool = this.#pool;

    const changes = async (
      sql: string,
      values: unknown[],
    ): Promise<boolean> => {
      const result = await pool.query(
        sql,
        values,
      );

      return result.rowCount === 1;
    };

    const key = (leased: LeasedDelivery): unknown[] => [
      leased.delivery.messageId,
      leased.delivery.messageCreatedAt,
      leased.claimToken,
    ];

    return {
      claim: async (request: ClaimRequest) => {
        const { rows } = await pool.query<ClaimedRow>(
          CLAIM_SQL,
          [
            request.now,
            request.limit,
            request.leaseExpiresAt,
          ],
        );

        return rows.map((row) => ({
          delivery: {
            messageId: row.message_id,
            messageCreatedAt: row.message_created_at,
            partitionKey: row.partition_key,
            attempts: row.attempts,
            leaseExpiresAt: row.locked_until,
          },
          claimToken: row.claim_token,
        }));
      },
      ack: (leased) => changes(
        ACK_SQL,
        key(leased),
      ),
      retryLater: (
        leased,
        at,
      ) => changes(
        RETRY_SQL,
        [
          ...key(leased),
          at,
        ],
      ),
      release: (
        leased,
        at,
      ) => changes(
        RELEASE_SQL,
        [
          ...key(leased),
          at ?? null,
        ],
      ),
    };
  }
}
