import type pg from 'pg';
import type {
  WebhookAttemptView,
  WebhookDeliveryDetail,
  WebhookDeliveryKey,
  WebhookDeliveryListQuery,
  WebhookDeliveryRepository,
  WebhookDeliveryRequeue,
  WebhookDeliveryStatus,
  WebhookDeliverySummary,
} from '../application/ports.js';
import type { WebhookEventType } from '../domain/webhook.js';

/** The columns of `webhook_deliveries` that {@link toSummary} reads. */
const SUMMARY_COLUMNS = `id, webhook_id, event_id, event_type, status, attempts, last_status_code, reason,
  available_at, created_at, updated_at`;

/**
 * The deliveries of one webhook of one account, newest first, after the cursor when there is one. A
 * missing filter or cursor is a NULL parameter that turns its condition off, so one statement serves
 * every query. It walks `webhook_deliveries_webhook_created` backwards; a status or event filter is
 * applied to the rows the walk reads, as no index holds them.
 */
const LIST_SQL = `
  SELECT ${SUMMARY_COLUMNS}
    FROM webhook_deliveries
   WHERE account_id = $1
     AND webhook_id = $2
     AND ($3::text IS NULL OR status = $3)
     AND ($4::text IS NULL OR event_type = $4)
     AND ($5::timestamptz IS NULL OR (created_at, id) < ($5, $6::text))
   ORDER BY created_at DESC, id DESC
   LIMIT $7`;

const FIND_SQL = `
  SELECT ${SUMMARY_COLUMNS}
    FROM webhook_deliveries
   WHERE id = $1 AND account_id = $2 AND webhook_id = $3`;

const ATTEMPTS_SQL = `
  SELECT attempt, at, status_code, reason, duration_ms
    FROM webhook_delivery_attempts
   WHERE delivery_id = $1
   ORDER BY attempt`;

/**
 * Makes a `failed` delivery of a live webhook due now, with its own attempt limit and deadline; its
 * last status code and reason stay. A webhook deleted after the check commits leaves a `pending`
 * delivery the dispatcher cancels as `webhook_deleted` when it claims it.
 */
const REQUEUE_SQL = `
  UPDATE webhook_deliveries
     SET status = 'pending',
         available_at = $4,
         attempt_limit = $5,
         deadline_at = $6,
         updated_at = $4
   WHERE id = $1
     AND account_id = $2
     AND webhook_id = $3
     AND status = 'failed'
     AND EXISTS (SELECT 1
                   FROM webhooks
                  WHERE webhooks.id = webhook_deliveries.webhook_id
                    AND webhooks.account_id = webhook_deliveries.account_id
                    AND webhooks.deleted_at IS NULL)
  RETURNING ${SUMMARY_COLUMNS}`;

/** A row of `webhook_deliveries` as the summary columns read it. */
interface SummaryRow {
  id: string;
  webhook_id: string;
  event_id: string;
  event_type: WebhookEventType;
  status: WebhookDeliveryStatus;
  attempts: number;
  last_status_code: number | null;
  reason: string | null;
  available_at: Date;
  created_at: Date;
  updated_at: Date;
}

/** A row of `webhook_delivery_attempts`. */
interface AttemptRow {
  attempt: number;
  at: Date;
  status_code: number | null;
  reason: string | null;
  duration_ms: number;
}

/** Maps a row to the summary it holds. */
function toSummary(row: SummaryRow): WebhookDeliverySummary {
  return {
    id: row.id,
    webhookId: row.webhook_id,
    eventId: row.event_id,
    eventType: row.event_type,
    status: row.status,
    attempts: row.attempts,
    lastStatusCode: row.last_status_code,
    reason: row.reason,
    availableAt: row.available_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Maps an attempt row to the attempt it holds. */
function toAttempt(row: AttemptRow): WebhookAttemptView {
  return {
    attempt: row.attempt,
    at: row.at,
    statusCode: row.status_code,
    reason: row.reason,
    durationMs: row.duration_ms,
  };
}

/** The `webhook_deliveries` and `webhook_delivery_attempts` tables, as the API reads and requeues them. */
export class PostgresWebhookDeliveryRepository implements WebhookDeliveryRepository {
  readonly #pool: pg.Pool;

  /**
   * Creates a repository that reads and writes through `pool`.
   *
   * @param pool - The pool; every statement is autocommitted on it.
   */
  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  /** {@inheritDoc WebhookDeliveryRepository.list} */
  async list(query: WebhookDeliveryListQuery): Promise<WebhookDeliverySummary[]> {
    const { rows } = await this.#pool.query<SummaryRow>(
      LIST_SQL,
      [
        query.accountId,
        query.webhookId,
        query.status ?? null,
        query.event ?? null,
        query.before?.createdAt ?? null,
        query.before?.id ?? null,
        query.limit,
      ],
    );

    return rows.map(toSummary);
  }

  /** {@inheritDoc WebhookDeliveryRepository.findById} */
  async findById(key: WebhookDeliveryKey): Promise<WebhookDeliveryDetail | null> {
    const { rows: [row] } = await this.#pool.query<SummaryRow>(
      FIND_SQL,
      [
        key.id,
        key.accountId,
        key.webhookId,
      ],
    );

    return row === undefined ? null : this.#withAttempts(row);
  }

  /** {@inheritDoc WebhookDeliveryRepository.requeue} */
  async requeue(requeue: WebhookDeliveryRequeue): Promise<WebhookDeliveryDetail | null> {
    const { rows: [row] } = await this.#pool.query<SummaryRow>(
      REQUEUE_SQL,
      [
        requeue.id,
        requeue.accountId,
        requeue.webhookId,
        requeue.now,
        requeue.attemptLimit,
        requeue.deadline,
      ],
    );

    return row === undefined ? null : this.#withAttempts(row);
  }

  // Read after the row, outside a transaction: attempts are only appended, so a settle in between
  // may add one the row does not count yet, but none the row counts is ever missing.
  async #withAttempts(row: SummaryRow): Promise<WebhookDeliveryDetail> {
    const { rows } = await this.#pool.query<AttemptRow>(
      ATTEMPTS_SQL,
      [row.id],
    );

    return {
      ...toSummary(row),
      attemptHistory: rows.map(toAttempt),
    };
  }
}
