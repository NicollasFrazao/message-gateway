import { manualAttemptRenewal } from '../domain/webhook-delivery.js';
import { ApplicationError } from './errors.js';
import type {
  Clock,
  WebhookDeliveryCursor,
  WebhookDeliveryDetail,
  WebhookDeliveryKey,
  WebhookDeliveryListQuery,
  WebhookDeliveryRepository,
  WebhookDeliverySummary,
  WebhookRepository,
} from './ports.js';

/** What the webhook delivery use cases need. */
export interface WebhookDeliveryDependencies {
  /** Where the webhook a delivery belongs to is checked: live and of the account. */
  webhooks: Pick<WebhookRepository, 'findById'>;
  deliveries: WebhookDeliveryRepository;
  clock: Clock;
}

/** A page of a webhook's deliveries, newest first, and where the next one starts. */
export interface WebhookDeliveryPage {
  deliveries: WebhookDeliverySummary[];
  /** Where the next page starts, or `null` when this is the last one. */
  next: WebhookDeliveryCursor | null;
}

function webhookNotFound(): ApplicationError {
  return new ApplicationError(
    'not_found',
    'the webhook does not exist',
  );
}

/**
 * The error of a delivery that cannot be reached: unknown, of another webhook or account, or of a
 * deleted webhook, all alike so that none tells the others apart.
 */
function deliveryNotFound(): ApplicationError {
  return new ApplicationError(
    'not_found',
    'the webhook delivery does not exist',
  );
}

/**
 * Checks that the account has this live webhook.
 *
 * @throws {@link ApplicationError} The error `missing` makes, when the account has no such webhook or it was deleted.
 */
async function requireWebhook(
  webhooks: Pick<WebhookRepository, 'findById'>,
  target: Pick<WebhookDeliveryKey, 'accountId' | 'webhookId'>,
  missing: () => ApplicationError,
): Promise<void> {
  const webhook = await webhooks.findById(
    target.accountId,
    target.webhookId,
  );

  if (webhook === null) {
    throw missing();
  }
}

/**
 * Finds the delivery of a live webhook of the account.
 *
 * @throws {@link ApplicationError} `not_found` When the webhook or the delivery cannot be reached.
 */
async function findDelivery(
  dependencies: WebhookDeliveryDependencies,
  key: WebhookDeliveryKey,
): Promise<WebhookDeliveryDetail> {
  await requireWebhook(
    dependencies.webhooks,
    key,
    deliveryNotFound,
  );

  const delivery = await dependencies.deliveries.findById(key);

  if (delivery === null) {
    throw deliveryNotFound();
  }

  return delivery;
}

/**
 * Lists a page of the deliveries of the account's webhook, newest first by (`createdAt`, `id`).
 *
 * @remarks
 * One more delivery than the page holds is read, so `next` is `null` exactly when nothing follows.
 *
 * @throws {@link ApplicationError} `not_found` When the account has no such webhook, or it was deleted.
 */
export async function listWebhookDeliveries(
  dependencies: WebhookDeliveryDependencies,
  query: WebhookDeliveryListQuery,
): Promise<WebhookDeliveryPage> {
  await requireWebhook(
    dependencies.webhooks,
    query,
    webhookNotFound,
  );

  const found = await dependencies.deliveries.list({
    ...query,
    limit: query.limit + 1,
  });

  const page = found.slice(
    0,
    query.limit,
  );

  const last = page.at(-1);

  return {
    deliveries: page,
    next: found.length > query.limit && last !== undefined
      ? {
          createdAt: last.createdAt,
          id: last.id,
        }
      : null,
  };
}

/**
 * Returns the delivery of the account's webhook with this id, with every recorded attempt, oldest first.
 *
 * @throws {@link ApplicationError} `not_found` When the webhook is unknown, of another account or
 * deleted, or the delivery is unknown or of another webhook.
 */
export async function getWebhookDelivery(
  dependencies: WebhookDeliveryDependencies,
  key: WebhookDeliveryKey,
): Promise<WebhookDeliveryDetail> {
  return findDelivery(
    dependencies,
    key,
  );
}

/**
 * Makes a `failed` delivery of the account's webhook `pending` again, due now, for exactly one more
 * post under a new 24-hour deadline, and returns it.
 *
 * @remarks
 * The attempt limit and the deadline come from `manualAttemptRenewal`. The requeue checks the status
 * in the same write that changes the row, so of two concurrent attempts only one succeeds; the other
 * reads the delivery again to say why it was refused.
 *
 * @throws {@link ApplicationError} `not_found` When the webhook is unknown, of another account or
 * deleted, or the delivery is unknown or of another webhook.
 * @throws {@link ApplicationError} `delivery_not_failed` When the delivery is not `failed`.
 */
export async function attemptWebhookDelivery(
  dependencies: WebhookDeliveryDependencies,
  key: WebhookDeliveryKey,
): Promise<WebhookDeliveryDetail> {
  const current = await findDelivery(
    dependencies,
    key,
  );

  const now = dependencies.clock.now();

  const renewal = manualAttemptRenewal(
    current.attempts,
    now,
  );

  const requeued = await dependencies.deliveries.requeue({
    ...key,
    now,
    attemptLimit: renewal.attemptLimit,
    deadline: renewal.deadline,
  });

  if (requeued !== null) {
    return requeued;
  }

  const after = await dependencies.deliveries.findById(key);

  if (after === null) {
    throw deliveryNotFound();
  }

  throw new ApplicationError(
    'delivery_not_failed',
    `only a failed delivery can be attempted again; this one is ${after.status}`,
  );
}

/** The webhook delivery use cases, bound to their dependencies. */
export interface WebhookDeliveryUseCases {
  /** {@inheritDoc listWebhookDeliveries} */
  list(query: WebhookDeliveryListQuery): Promise<WebhookDeliveryPage>;

  /** {@inheritDoc getWebhookDelivery} */
  get(key: WebhookDeliveryKey): Promise<WebhookDeliveryDetail>;

  /** {@inheritDoc attemptWebhookDelivery} */
  attempt(key: WebhookDeliveryKey): Promise<WebhookDeliveryDetail>;
}

/** Builds the webhook delivery use cases over one webhook repository, delivery repository and clock, as a composition root hands them out. */
export function webhookDeliveryUseCases(dependencies: WebhookDeliveryDependencies): WebhookDeliveryUseCases {
  return {
    list: (query) => listWebhookDeliveries(
      dependencies,
      query,
    ),
    get: (key) => getWebhookDelivery(
      dependencies,
      key,
    ),
    attempt: (key) => attemptWebhookDelivery(
      dependencies,
      key,
    ),
  };
}
