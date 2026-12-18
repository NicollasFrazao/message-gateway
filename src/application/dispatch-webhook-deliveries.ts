import type { RetryPolicy } from '../domain/retry-policy.js';
import {
  decideAfterWebhookAttempt,
  webhookDeliveryDeadline,
  type WebhookDeliveryDecision,
} from '../domain/webhook-delivery.js';
import { isExpired } from '../domain/retry-policy.js';
import type { Webhook } from '../domain/webhook.js';
import type {
  ClaimedWebhookDelivery,
  Clock,
  Metrics,
  WebhookAttemptRecord,
  WebhookDeliveryVerdict,
  WebhookDispatchReader,
  WebhookDispatchTarget,
  WebhookSender,
  WebhookSendResult,
  WebhookSignatures,
} from './ports.js';

/** The counter a delivery skipped because its webhook is disabled adds one to. */
export const WEBHOOK_DELIVERY_SKIPPED_DISABLED = 'webhook_delivery_skipped_disabled';

/** The reason a delivery is cancelled with when its webhook was deleted. */
const WEBHOOK_DELETED = 'webhook_deleted';

/** The reason a delivery fails with when it is claimed past its deadline, before any post. */
const EXPIRED = 'expired';

const MS_PER_SECOND = 1000;

/** What {@link dispatchWebhookDeliveries} needs. */
export interface WebhookDispatchDependencies {
  /** Reads the webhooks of a batch, deleted ones included. */
  readonly webhooks: WebhookDispatchReader;
  readonly sender: WebhookSender;
  readonly signatures: WebhookSignatures;
  readonly clock: Clock;
  /** Counts the deliveries skipped because their webhook is disabled. */
  readonly metrics: Metrics;
  /** The backoff between attempts and the most attempts of a delivery, the first one included. */
  readonly retryPolicy: RetryPolicy;
  /** A source of numbers in [0, 1) for the backoff's jitter, such as `Math.random`. */
  readonly random: () => number;
  /** How long a delivery whose webhook is disabled waits before it is claimed again. */
  readonly disabledRetryDelayMs: number;
  /** How long after one delivery of a batch failed on its own, such as its signing throwing, its row is due again. */
  readonly failureRetryDelayMs: number;
  /** Told about each delivery of a batch that failed on its own, such as to log it; it must not throw. */
  readonly onDeliveryFailed: (
    delivery: ClaimedWebhookDelivery,
    error: unknown,
  ) => void;
}

/** Returns the time `ms` milliseconds after now. */
function later(
  dependencies: WebhookDispatchDependencies,
  ms: number,
): Date {
  return new Date(dependencies.clock.now().getTime() + ms);
}

/**
 * Returns the deadline of `delivery`: its own, set by a manual attempt, or `createdAt` plus 24 hours.
 */
function deadlineOf(delivery: ClaimedWebhookDelivery): Date {
  return delivery.deadlineAt ?? webhookDeliveryDeadline(delivery.createdAt);
}

/** Returns the retry policy of `delivery`: the dispatcher's, with its own attempt limit in place of `maxAttempts` when a manual attempt set one. */
function policyOf(
  dependencies: WebhookDispatchDependencies,
  delivery: ClaimedWebhookDelivery,
): RetryPolicy {
  return {
    ...dependencies.retryPolicy,
    maxAttempts: delivery.attemptLimit ?? dependencies.retryPolicy.maxAttempts,
  };
}

/** Returns the headers of one post of `delivery`, signed with `signature`. */
function headersOf(
  delivery: ClaimedWebhookDelivery,
  signature: string,
): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'X-Webhook-Id': delivery.eventId,
    'X-Webhook-Event': delivery.eventType,
    'X-Webhook-Attempt': String(delivery.attempts + 1),
    'X-Webhook-Signature': signature,
  };
}

/** Returns the record of an attempt that started at `at` and ended as `decision` says. */
function attemptRecord(
  at: Date,
  result: WebhookSendResult,
  decision: WebhookDeliveryDecision,
): WebhookAttemptRecord {
  return {
    at,
    statusCode: decision.statusCode,
    reason: decision.attemptReason,
    durationMs: Math.max(
      0,
      Math.round(result.durationMs),
    ),
  };
}

/** Maps the decision about an attempt to the verdict that records it. */
function verdictOf(
  decision: WebhookDeliveryDecision,
  attempt: WebhookAttemptRecord,
): WebhookDeliveryVerdict {
  switch (decision.action) {
    case 'delivered': {
      return {
        kind: 'settle',
        status: 'delivered',
        lastStatusCode: decision.statusCode,
        reason: null,
        attempt,
      };
    }

    case 'retry': {
      return {
        kind: 'retry_later',
        at: decision.at,
        lastStatusCode: decision.statusCode,
        reason: decision.attemptReason,
        attempt,
      };
    }

    case 'failed': {
      return {
        kind: 'settle',
        status: 'failed',
        lastStatusCode: decision.statusCode,
        reason: decision.reason,
        attempt,
      };
    }
  }
}

/** Signs and posts one delivery to its live, enabled webhook, and returns the verdict on what came back. */
async function post(
  dependencies: WebhookDispatchDependencies,
  delivery: ClaimedWebhookDelivery,
  webhook: Webhook,
): Promise<WebhookDeliveryVerdict> {
  const at = dependencies.clock.now();
  const body = JSON.stringify(delivery.payload);

  const signature = dependencies.signatures.sign(
    webhook.secretsAt(at),
    body,
    Math.floor(at.getTime() / MS_PER_SECOND),
  );

  const result = await dependencies.sender.send({
    url: webhook.url,
    headers: headersOf(
      delivery,
      signature,
    ),
    body,
  });

  const decision = decideAfterWebhookAttempt({
    policy: policyOf(
      dependencies,
      delivery,
    ),
    result,
    attempt: delivery.attempts + 1,
    now: dependencies.clock.now(),
    deadline: deadlineOf(delivery),
    random: dependencies.random,
  });

  return verdictOf(
    decision,
    attemptRecord(
      at,
      result,
      decision,
    ),
  );
}

/** Decides what becomes of one delivery: cancelled, skipped, expired, or posted. */
async function dispatch(
  dependencies: WebhookDispatchDependencies,
  delivery: ClaimedWebhookDelivery,
  target: WebhookDispatchTarget | undefined,
): Promise<WebhookDeliveryVerdict> {
  if (
    target === undefined
    || target.deleted
  ) {
    return {
      kind: 'settle',
      status: 'cancelled',
      lastStatusCode: null,
      reason: WEBHOOK_DELETED,
    };
  }

  if (isExpired(
    deadlineOf(delivery),
    dependencies.clock.now(),
  )) {
    return {
      kind: 'settle',
      status: 'failed',
      lastStatusCode: null,
      reason: EXPIRED,
    };
  }

  if (!target.webhook.enabled) {
    dependencies.metrics.increment(WEBHOOK_DELIVERY_SKIPPED_DISABLED);

    return {
      kind: 'release',
      at: later(
        dependencies,
        dependencies.disabledRetryDelayMs,
      ),
    };
  }

  return post(
    dependencies,
    delivery,
    target.webhook,
  );
}

/**
 * Posts the webhook deliveries of one claimed batch, signed, and returns the verdict on each: the
 * batch handler of the dispatcher's loop.
 *
 * @remarks
 * The batch's webhooks are read in one call, deleted ones included. A delivery whose webhook was
 * deleted is `cancelled` with the reason `webhook_deleted`, and one claimed at or after its deadline
 * `failed` as `expired`, both without an attempt. The deadline is the delivery's own `deadlineAt`
 * when a manual attempt set one, `createdAt` plus 24 hours otherwise. One whose webhook is
 * disabled is released, due again after `disabledRetryDelayMs`, and counted as
 * {@link WEBHOOK_DELIVERY_SKIPPED_DISABLED}; it is not failed, so enabling the webhook again before
 * the deadline still delivers it.
 *
 * Every other delivery is serialised, signed with each secret the webhook holds at the time
 * (`Webhook.secretsAt`), and posted with `Content-Type`, `X-Webhook-Id` (the event id, the same for
 * every attempt and every webhook), `X-Webhook-Event`, `X-Webhook-Attempt` and `X-Webhook-Signature`.
 * The posts of a batch run at once. What came back is classified by
 * {@link decideAfterWebhookAttempt}, under the same deadline and under `retryPolicy` with its
 * `maxAttempts` replaced by the delivery's own `attemptLimit` when a manual attempt set one, and the
 * verdict carries the attempt's record.
 *
 * A delivery that throws on its own, such as signing without a secret, is reported to
 * `onDeliveryFailed` and released, due again after `failureRetryDelayMs`, with no attempt recorded,
 * since no post is known to have been made; the other deliveries keep their own verdicts.
 *
 * @param dependencies - The webhooks' reader, the sender, the signatures, the clock, the metrics, the retry policy and the delays.
 * @param deliveries - The claimed deliveries of the batch.
 *
 * @returns The verdict on each delivery, in the order of `deliveries`.
 *
 * @throws Whatever the webhooks' reader throws; the queue then releases every row of the batch.
 */
export async function dispatchWebhookDeliveries(
  dependencies: WebhookDispatchDependencies,
  deliveries: readonly ClaimedWebhookDelivery[],
): Promise<WebhookDeliveryVerdict[]> {
  const ids = [...new Set(deliveries.map((delivery) => delivery.webhookId))];
  const targets = await dependencies.webhooks.findManyIncludingDeleted(ids);

  const byId = new Map(targets.map((target) => [
    target.webhook.id,
    target,
  ]));

  return Promise.all(deliveries.map(async (delivery) => {
    try {
      return await dispatch(
        dependencies,
        delivery,
        byId.get(delivery.webhookId),
      );
    } catch (error) {
      dependencies.onDeliveryFailed(
        delivery,
        error,
      );

      return {
        kind: 'release',
        at: later(
          dependencies,
          dependencies.failureRetryDelayMs,
        ),
      };
    }
  }));
}
