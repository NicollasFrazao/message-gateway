import type {
  WebhookDeliveryCursor,
  WebhookDeliveryDetail,
  WebhookDeliveryKey,
  WebhookDeliveryListQuery,
  WebhookDeliveryRepository,
  WebhookDeliveryRequeue,
  WebhookDeliverySummary,
  WebhookRepository,
} from '../../src/application/ports.js';
import type { InMemoryWebhookDeliveries, StoredWebhookDelivery } from './in-memory-webhook-deliveries.js';

/** Orders deliveries newest first by (`createdAt`, `id`), as the list's index is walked backwards. */
function newestFirst(
  left: StoredWebhookDelivery,
  right: StoredWebhookDelivery,
): number {
  const difference = right.createdAt.getTime() - left.createdAt.getTime();

  if (difference !== 0) {
    return difference;
  }

  if (left.id === right.id) {
    return 0;
  }

  return left.id < right.id ? 1 : -1;
}

/** Whether `row` comes strictly before the cursor in (`createdAt`, `id`) order. */
function isBefore(
  row: StoredWebhookDelivery,
  cursor: WebhookDeliveryCursor | undefined,
): boolean {
  if (cursor === undefined) {
    return true;
  }

  const difference = row.createdAt.getTime() - cursor.createdAt.getTime();

  return difference < 0 || (difference === 0 && row.id < cursor.id);
}

/** Projects a stored row on the summary the API lists. */
function toSummary(row: StoredWebhookDelivery): WebhookDeliverySummary {
  return {
    id: row.id,
    webhookId: row.webhookId,
    eventId: row.eventId,
    eventType: row.eventType,
    status: row.status,
    attempts: row.attempts,
    lastStatusCode: row.lastStatusCode,
    reason: row.reason,
    availableAt: row.availableAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * The API's view of {@link InMemoryWebhookDeliveries}: the rows and the attempts the dispatcher's
 * in-memory queue writes, with the webhooks' liveness read from a {@link WebhookRepository}.
 */
export class InMemoryWebhookDeliveryRepository implements WebhookDeliveryRepository {
  readonly #deliveries: InMemoryWebhookDeliveries;

  readonly #webhooks: Pick<WebhookRepository, 'findById'>;

  constructor(
    deliveries: InMemoryWebhookDeliveries,
    webhooks: Pick<WebhookRepository, 'findById'>,
  ) {
    this.#deliveries = deliveries;
    this.#webhooks = webhooks;
  }

  /** {@inheritDoc WebhookDeliveryRepository.list} */
  list(query: WebhookDeliveryListQuery): Promise<WebhookDeliverySummary[]> {
    return Promise.resolve(this.#deliveries.rows
      .filter((row) => row.accountId === query.accountId
        && row.webhookId === query.webhookId
        && (query.status === undefined || row.status === query.status)
        && (query.event === undefined || row.eventType === query.event)
        && isBefore(
          row,
          query.before,
        ))
      .toSorted(newestFirst)
      .slice(
        0,
        query.limit,
      )
      .map(toSummary));
  }

  /** {@inheritDoc WebhookDeliveryRepository.findById} */
  findById(key: WebhookDeliveryKey): Promise<WebhookDeliveryDetail | null> {
    const row = this.#find(key);

    return Promise.resolve(row === undefined ? null : this.#detail(row));
  }

  /** {@inheritDoc WebhookDeliveryRepository.requeue} */
  async requeue(requeue: WebhookDeliveryRequeue): Promise<WebhookDeliveryDetail | null> {
    const webhook = await this.#webhooks.findById(
      requeue.accountId,
      requeue.webhookId,
    );

    const row = this.#find(requeue);

    if (
      webhook === null
      || row?.status !== 'failed'
    ) {
      return null;
    }

    row.status = 'pending';
    row.availableAt = requeue.now;
    row.attemptLimit = requeue.attemptLimit;
    row.deadlineAt = requeue.deadline;
    row.updatedAt = requeue.now;

    return this.#detail(row);
  }

  #find(key: WebhookDeliveryKey): StoredWebhookDelivery | undefined {
    return this.#deliveries.rows.find((row) => row.id === key.id
      && row.accountId === key.accountId
      && row.webhookId === key.webhookId);
  }

  #detail(row: StoredWebhookDelivery): WebhookDeliveryDetail {
    return {
      ...toSummary(row),
      attemptHistory: this.#deliveries.attempts
        .filter((attempt) => attempt.deliveryId === row.id)
        .toSorted((
          left,
          right,
        ) => left.attempt - right.attempt)
        .map((attempt) => ({
          attempt: attempt.attempt,
          at: attempt.at,
          statusCode: attempt.statusCode,
          reason: attempt.reason,
          durationMs: attempt.durationMs,
        })),
    };
  }
}
