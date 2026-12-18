import type pg from 'pg';
import type {
  ClaimedWebhookDelivery,
  Clock,
  ConsumeOptions,
  ConsumeSummary,
  Timer,
  WebhookAttemptRecord,
  WebhookDeliveryBatchHandler,
  WebhookDeliveryQueue,
  WebhookDeliveryVerdict,
  WebhookPayload,
} from '../application/ports.js';
import type { WebhookEventType } from '../domain/webhook.js';
import type { ClaimRequest, LeaseStore, LeaseTiming, LeaseVerdicts, SettleEntry } from './lease-consumer.js';
import { consumeLeases } from './lease-consumer.js';
import { runInTransaction } from './transaction.js';

/**
 * The verdicts of the webhook dispatcher's drain: a failed batch is released to be due again, since no
 * attempt is known to have been made, and `settle` counts as `acked`.
 */
export const WEBHOOK_DELIVERY_VERDICTS: LeaseVerdicts<WebhookDeliveryVerdict> = {
  release: { kind: 'release' },
  /** Releases the row to be due at `at`, recording no attempt. */
  failed: (at) => ({
    kind: 'release',
    at,
  }),
  /** Counts `settle` as acked, and the other verdicts under their own kind. */
  countOf: (verdict) => {
    switch (verdict.kind) {
      case 'settle': {
        return 'acked';
      }

      case 'retry_later': {
        return 'retried';
      }

      case 'release': {
        return 'released';
      }
    }
  },
};

/**
 * Claims the due `pending` deliveries whose lease is absent or over, earliest first, in one
 * statement: the rows are locked with `SKIP LOCKED`, so concurrent claims never wait on nor take each
 * other's rows, and each gets a new fencing token. One autocommitted statement holds no lock past
 * itself, which PgBouncer in transaction mode requires. The scan walks
 * `webhook_deliveries_pending_available_at`.
 */
const CLAIM_SQL = `
  WITH due AS (
    SELECT id
      FROM webhook_deliveries
     WHERE status = 'pending'
       AND available_at <= $1
       AND (locked_until IS NULL OR locked_until <= $1)
     ORDER BY available_at
     LIMIT $2
       FOR UPDATE SKIP LOCKED
  )
  UPDATE webhook_deliveries
     SET locked_until = $3,
         claim_token = gen_random_uuid()
    FROM due
   WHERE webhook_deliveries.id = due.id
  RETURNING webhook_deliveries.id, webhook_deliveries.webhook_id, webhook_deliveries.account_id,
            webhook_deliveries.event_id, webhook_deliveries.event_type, webhook_deliveries.payload,
            webhook_deliveries.attempts, webhook_deliveries.available_at, webhook_deliveries.created_at,
            webhook_deliveries.attempt_limit, webhook_deliveries.deadline_at,
            webhook_deliveries.locked_until, webhook_deliveries.claim_token::text AS claim_token`;

/**
 * The rows of many claims, each only while its token is the one claimed with and it is still
 * `pending`: a row a webhook delete cancelled while it was claimed is left as it is.
 */
const CLAIMED_ROWS = `
  webhook_deliveries.id = settled.id
     AND webhook_deliveries.claim_token = settled.claim_token
     AND webhook_deliveries.status = 'pending'`;

/** Ends the settled rows of a batch, in one statement whatever their number, counting an attempt where one was made. */
const SETTLE_SQL = `
  UPDATE webhook_deliveries
     SET status = settled.status,
         last_status_code = settled.last_status_code,
         reason = settled.reason,
         attempts = webhook_deliveries.attempts + settled.added_attempts,
         locked_until = NULL,
         claim_token = NULL,
         updated_at = $1
    FROM unnest($2::text[], $3::uuid[], $4::text[], $5::integer[], $6::text[], $7::integer[])
      AS settled(id, claim_token, status, last_status_code, reason, added_attempts)
   WHERE ${CLAIMED_ROWS}
  RETURNING webhook_deliveries.id, webhook_deliveries.attempts`;

/**
 * Ends the claims of the retried and released rows of a batch, in one statement whatever their
 * number: each row is due at its time, or stays due as it was when the time is null; a retried row
 * counts its attempt and keeps its last status code and reason, a released one changes neither.
 */
const REQUEUE_SQL = `
  UPDATE webhook_deliveries
     SET available_at = COALESCE(settled.available_at, webhook_deliveries.available_at),
         attempts = webhook_deliveries.attempts + settled.added_attempts,
         last_status_code = CASE WHEN settled.added_attempts > 0
                                 THEN settled.last_status_code
                                 ELSE webhook_deliveries.last_status_code END,
         reason = CASE WHEN settled.added_attempts > 0
                       THEN settled.reason
                       ELSE webhook_deliveries.reason END,
         locked_until = NULL,
         claim_token = NULL,
         updated_at = $1
    FROM unnest($2::text[], $3::uuid[], $4::timestamptz[], $5::integer[], $6::text[], $7::integer[])
      AS settled(id, claim_token, available_at, last_status_code, reason, added_attempts)
   WHERE ${CLAIMED_ROWS}
  RETURNING webhook_deliveries.id, webhook_deliveries.attempts`;

/** Records the attempts of the rows whose claim held, in one statement whatever their number. */
const INSERT_ATTEMPTS_SQL = `
  INSERT INTO webhook_delivery_attempts (delivery_id, attempt, at, status_code, reason, duration_ms)
  SELECT * FROM unnest($1::text[], $2::integer[], $3::timestamptz[], $4::integer[], $5::text[], $6::integer[])`;

/** A claimed row, as {@link CLAIM_SQL} returns it. */
interface ClaimedRow {
  id: string;
  webhook_id: string;
  account_id: string;
  event_id: string;
  event_type: WebhookEventType;
  payload: WebhookPayload;
  attempts: number;
  available_at: Date;
  created_at: Date;
  attempt_limit: number | null;
  deadline_at: Date | null;
  locked_until: Date;
  claim_token: string;
}

/** A row a settle statement changed, as it returns it. */
interface SettledRow {
  id: string;
  attempts: number;
}

/** A settle entry of the webhook deliveries. */
type WebhookSettleEntry = SettleEntry<ClaimedWebhookDelivery, WebhookDeliveryVerdict>;

/** One settle statement to run: its text, the time it stamps, its entries and the arrays of their verdicts. */
interface SettleStatement {
  readonly sql: string;
  readonly now: Date;
  readonly entries: readonly WebhookSettleEntry[];
  readonly verdictArrays: readonly unknown[];
}

/** The attempt a verdict records, if any. */
function attemptOf(verdict: WebhookDeliveryVerdict): WebhookAttemptRecord | undefined {
  return verdict.kind === 'release' ? undefined : verdict.attempt;
}

/** The attempts a verdict counts: one when it records an attempt, none otherwise. */
function addedAttempts(verdict: WebhookDeliveryVerdict): number {
  return attemptOf(verdict) === undefined ? 0 : 1;
}

/** The last status code a verdict stores, or `null` for a release, which stores none. */
function lastStatusCodeOf(verdict: WebhookDeliveryVerdict): number | null {
  return verdict.kind === 'release' ? null : verdict.lastStatusCode;
}

/** The reason a verdict stores, or `null` for a release, which stores none. */
function reasonOf(verdict: WebhookDeliveryVerdict): string | null {
  return verdict.kind === 'release' ? null : verdict.reason;
}

/** The time a requeue verdict makes its row due, or `null` to leave it due as it was. */
function dueAt(verdict: WebhookDeliveryVerdict): Date | null {
  return verdict.kind === 'settle' ? null : verdict.at ?? null;
}

/** The status a settle verdict stores, or `null` for any other verdict. */
function statusOf(verdict: WebhookDeliveryVerdict): string | null {
  return verdict.kind === 'settle' ? verdict.status : null;
}

/** What a {@link PostgresWebhookDeliveryQueue} runs on, besides the pool. */
export interface PostgresWebhookDeliveryQueueOptions extends LeaseTiming {
  /** What leases, the due time of rows and their `updated_at` are measured on. */
  readonly clock: Clock;
  /** What idle polls and the shutdown deadline wait on. */
  readonly timer: Timer;
}

/** The `webhook_deliveries` table as the dispatcher consumes it, under leases fenced by a claim token (ADR 0007). */
export class PostgresWebhookDeliveryQueue implements WebhookDeliveryQueue {
  readonly #pool: pg.Pool;

  readonly #options: PostgresWebhookDeliveryQueueOptions;

  /**
   * Creates a queue over the webhook deliveries of `pool`.
   *
   * @param pool - The pool; each claim is one statement on it, and each batch's verdicts one short transaction of at most three.
   * @param options - The clock, the timer, the lease and the waits.
   */
  constructor(
    pool: pg.Pool,
    options: PostgresWebhookDeliveryQueueOptions,
  ) {
    this.#pool = pool;
    this.#options = options;
  }

  /** {@inheritDoc WebhookDeliveryQueue.consume} */
  consume(
    handler: WebhookDeliveryBatchHandler,
    options: ConsumeOptions<ClaimedWebhookDelivery>,
  ): Promise<ConsumeSummary> {
    return consumeLeases(
      {
        store: this.#store(),
        verdicts: WEBHOOK_DELIVERY_VERDICTS,
        clock: this.#options.clock,
        timer: this.#options.timer,
        timing: this.#options,
      },
      handler,
      options,
    );
  }

  #store(): LeaseStore<ClaimedWebhookDelivery, WebhookDeliveryVerdict> {
    return {
      claim: (request) => this.#claim(request),
      settle: (entries) => runInTransaction(
        this.#pool,
        (client) => this.#settle(
          client,
          entries,
        ),
      ),
    };
  }

  async #claim(request: ClaimRequest): Promise<{
    delivery: ClaimedWebhookDelivery;
    claimToken: string;
  }[]> {
    const { rows } = await this.#pool.query<ClaimedRow>(
      CLAIM_SQL,
      [
        request.now,
        request.limit,
        request.leaseExpiresAt,
      ],
    );

    return rows
      .toSorted((
        left,
        right,
      ) => left.available_at.getTime() - right.available_at.getTime())
      .map((row) => ({
        delivery: {
          id: row.id,
          webhookId: row.webhook_id,
          accountId: row.account_id,
          eventId: row.event_id,
          eventType: row.event_type,
          payload: row.payload,
          attempts: row.attempts,
          createdAt: row.created_at,
          attemptLimit: row.attempt_limit,
          deadlineAt: row.deadline_at,
          leaseExpiresAt: row.locked_until,
        },
        claimToken: row.claim_token,
      }));
  }

  // The settles, the requeues, then the attempts of the rows whose fence held, on one client, so an
  // attempt is never written for a claim that was lost.
  async #settle(
    client: pg.PoolClient,
    entries: readonly WebhookSettleEntry[],
  ): Promise<readonly boolean[]> {
    const now = this.#options.clock.now();
    const settles = entries.filter((entry) => entry.verdict.kind === 'settle');
    const requeues = entries.filter((entry) => entry.verdict.kind !== 'settle');

    const settled = await this.#run(
      client,
      {
        sql: SETTLE_SQL,
        now,
        entries: settles,
        verdictArrays: [
          settles.map((entry) => statusOf(entry.verdict)),
          settles.map((entry) => lastStatusCodeOf(entry.verdict)),
          settles.map((entry) => reasonOf(entry.verdict)),
          settles.map((entry) => addedAttempts(entry.verdict)),
        ],
      },
    );

    const requeued = await this.#run(
      client,
      {
        sql: REQUEUE_SQL,
        now,
        entries: requeues,
        verdictArrays: [
          requeues.map((entry) => dueAt(entry.verdict)),
          requeues.map((entry) => lastStatusCodeOf(entry.verdict)),
          requeues.map((entry) => reasonOf(entry.verdict)),
          requeues.map((entry) => addedAttempts(entry.verdict)),
        ],
      },
    );

    const changed = new Map([
      ...settled,
      ...requeued,
    ]);

    await this.#recordAttempts(
      client,
      entries,
      changed,
    );

    return entries.map((entry) => changed.has(entry.leased.delivery.id));
  }

  // Runs one settle statement over `entries`, or none when there are none, and gives the attempts of each row it changed.
  async #run(
    client: pg.PoolClient,
    {
      sql,
      now,
      entries,
      verdictArrays,
    }: SettleStatement,
  ): Promise<Map<string, number>> {
    if (entries.length === 0) {
      return new Map();
    }

    const { rows } = await client.query<SettledRow>(
      sql,
      [
        now,
        entries.map((entry) => entry.leased.delivery.id),
        entries.map((entry) => entry.leased.claimToken),
        ...verdictArrays,
      ],
    );

    return new Map(rows.map((row) => [
      row.id,
      row.attempts,
    ]));
  }

  async #recordAttempts(
    client: pg.PoolClient,
    entries: readonly WebhookSettleEntry[],
    changed: ReadonlyMap<string, number>,
  ): Promise<void> {
    const recorded = entries.flatMap((entry) => {
      const attempt = attemptOf(entry.verdict);
      const number = changed.get(entry.leased.delivery.id);

      if (
        attempt === undefined
        || number === undefined
      ) {
        return [];
      }

      return [
        {
          id: entry.leased.delivery.id,
          number,
          attempt,
        },
      ];
    });

    if (recorded.length === 0) {
      return;
    }

    await client.query(
      INSERT_ATTEMPTS_SQL,
      [
        recorded.map((row) => row.id),
        recorded.map((row) => row.number),
        recorded.map((row) => row.attempt.at),
        recorded.map((row) => row.attempt.statusCode),
        recorded.map((row) => row.attempt.reason),
        recorded.map((row) => row.attempt.durationMs),
      ],
    );
  }
}
