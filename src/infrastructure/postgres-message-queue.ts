import type {
  Clock,
  ConsumeOptions,
  ConsumeSummary,
  DeliveryBatchHandler,
  DeliveryVerdict,
  MessageQueue,
  QueueSnapshot,
  Timer,
} from '../application/ports.js';
import type { Queryable } from './database.js';
import type { ClaimRequest, LeaseStore, LeaseTiming, SettleEntry } from './lease-consumer.js';
import { consumeLeases, DELIVERY_VERDICTS } from './lease-consumer.js';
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

/**
 * The rows of many claims, each only while its token is the one claimed with: `unnest` turns the
 * arrays of keys and tokens into rows, and the join on the primary key finds each one.
 */
const CLAIMED_ROWS = `
  outbox.message_id = settled.message_id
     AND outbox.message_created_at = settled.message_created_at
     AND outbox.claim_token = settled.claim_token`;

/** Removes the acked rows of a batch, in one statement whatever their number. */
const ACK_SQL = `
  DELETE FROM outbox
   USING unnest($1::text[], $2::timestamptz[], $3::uuid[]) AS settled(message_id, message_created_at, claim_token)
   WHERE ${CLAIMED_ROWS}
  RETURNING outbox.message_id, outbox.message_created_at`;

/**
 * Ends the claims of the retried and released rows of a batch, in one statement whatever their
 * number: each row is due at its time, or stays due as it was when the time is null, and counts the
 * deliveries it adds (one for `retry_later`, none for `release`).
 */
const REQUEUE_SQL = `
  UPDATE outbox
     SET available_at = COALESCE(settled.available_at, outbox.available_at),
         attempts = outbox.attempts + settled.added_attempts,
         locked_until = NULL,
         claim_token = NULL
    FROM unnest($1::text[], $2::timestamptz[], $3::uuid[], $4::timestamptz[], $5::integer[])
      AS settled(message_id, message_created_at, claim_token, available_at, added_attempts)
   WHERE ${CLAIMED_ROWS}
  RETURNING outbox.message_id, outbox.message_created_at`;

/** The key of a row a settle statement changed, as it returns it. */
interface SettledRow {
  message_id: string;
  message_created_at: Date;
}

/** A text key of a row, by its message id and creation time, to match the rows a statement returns. */
function rowKey(
  messageId: string,
  messageCreatedAt: Date,
): string {
  return `${messageId}@${String(messageCreatedAt.getTime())}`;
}

/** The key columns and token of each entry, as the first three arrays of the settle statements take them. */
function keyArrays(entries: readonly SettleEntry[]): unknown[] {
  return [
    entries.map((entry) => entry.leased.delivery.messageId),
    entries.map((entry) => entry.leased.delivery.messageCreatedAt),
    entries.map((entry) => entry.leased.claimToken),
  ];
}

/** The deliveries a requeue verdict counts: one for `retry_later`, none for `release`. */
function addedAttempts(verdict: DeliveryVerdict): number {
  return verdict.kind === 'retry_later' ? 1 : 0;
}

/** The time a requeue verdict makes its row due, or `null` to leave it due as it was. */
function dueAt(verdict: DeliveryVerdict): Date | null {
  return verdict.kind === 'ack' ? null : verdict.at ?? null;
}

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
   * @param pool - The pool; each claim is one statement on it, and each batch's verdicts at most two.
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
    handler: DeliveryBatchHandler,
    options: ConsumeOptions,
  ): Promise<ConsumeSummary> {
    return consumeLeases(
      {
        store: this.#store(),
        verdicts: DELIVERY_VERDICTS,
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
      settle: async (entries) => {
        const acks = entries.filter((entry) => entry.verdict.kind === 'ack');
        const requeues = entries.filter((entry) => entry.verdict.kind !== 'ack');

        // One after the other, so a batch holds one connection of the pool at a time.
        const acked = await this.#settled(
          ACK_SQL,
          acks,
          [],
        );

        const requeued = await this.#settled(
          REQUEUE_SQL,
          requeues,
          [
            requeues.map((entry) => dueAt(entry.verdict)),
            requeues.map((entry) => addedAttempts(entry.verdict)),
          ],
        );

        return entries.map((entry) => {
          const key = rowKey(
            entry.leased.delivery.messageId,
            entry.leased.delivery.messageCreatedAt,
          );

          return entry.verdict.kind === 'ack' ? acked.has(key) : requeued.has(key);
        });
      },
    };
  }

  // Runs one settle statement over `entries`, or none when there are none, and gives the keys of the rows it changed.
  async #settled(
    sql: string,
    entries: readonly SettleEntry[],
    extraArrays: readonly unknown[],
  ): Promise<Set<string>> {
    if (entries.length === 0) {
      return new Set();
    }

    const { rows } = await this.#pool.query<SettledRow>(
      sql,
      [
        ...keyArrays(entries),
        ...extraArrays,
      ],
    );

    return new Set(rows.map((row) => rowKey(
      row.message_id,
      row.message_created_at,
    )));
  }
}
