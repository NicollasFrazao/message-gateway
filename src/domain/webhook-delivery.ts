import { backoffDelayMs, isExpired, type RetryPolicy } from './retry-policy.js';

/** How long, in milliseconds, after it was written a webhook delivery may still be attempted: 24 hours. */
export const WEBHOOK_DELIVERY_DEADLINE_MS = 86_400_000;

const MS_PER_SECOND = 1000;
const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;
const HTTP_REQUEST_TIMEOUT = 408;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR_MIN = 500;
const HTTP_SERVER_ERROR_MAX = 599;

/** `Retry-After` as delta seconds: one or more digits. */
const DELTA_SECONDS_PATTERN = /^\d+$/;

/**
 * `Retry-After` in the shape of an HTTP date in the IMF-fixdate form, such as
 * `Wed, 21 Oct 2026 07:28:00 GMT`; `Date.parse` then refuses an unknown month.
 */
const IMF_FIXDATE_PATTERN = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * How one attempt to post a webhook delivery ended: the receiver answered with a status, no answer
 * came in time, the connection failed, or the host resolved to a blocked address.
 */
export type WebhookAttemptResult =
  | {
    readonly kind: 'response';
    readonly statusCode: number;
    /** The `Retry-After` header as received, or `null` when absent. */
    readonly retryAfter: string | null;
  }
  | { readonly kind: 'timeout' }
  | {
    readonly kind: 'connection_error';
    readonly reason: string;
  }
  | { readonly kind: 'blocked_address' };

/**
 * What follows an attempt: the delivery is done, is tried again at a time, or is given up.
 *
 * @remarks
 * `statusCode` is the status of the attempt, `null` when none arrived, and is kept as the delivery's
 * last status code. `attemptReason` is why this attempt did not succeed (`http_<code>`, `timeout`,
 * `connection_error` or `blocked_address`), `null` for a 2xx, as the attempt's record keeps it. A
 * retry stores `attemptReason` on the delivery; a failure stores its own `reason`, which is
 * `attemptReason` for a refused status or address, `attempts_exhausted` or `expired` otherwise.
 */
export type WebhookDeliveryDecision =
  | {
    readonly action: 'delivered';
    readonly statusCode: number;
    readonly attemptReason: null;
  }
  | {
    readonly action: 'retry';
    readonly at: Date;
    readonly statusCode: number | null;
    readonly attemptReason: string;
  }
  | {
    readonly action: 'failed';
    readonly reason: string;
    readonly statusCode: number | null;
    readonly attemptReason: string;
  };

/** What {@link decideAfterWebhookAttempt} weighs. */
export interface WebhookAttemptOutcome {
  /** The backoff and the most attempts, the first one included. */
  readonly policy: RetryPolicy;
  readonly result: WebhookAttemptResult;
  /** The number of the attempt that produced `result`, from 1. */
  readonly attempt: number;
  /** When the attempt ended; an HTTP date in `Retry-After` is taken relative to it. */
  readonly now: Date;
  /** The last moment a retry may be due: the delivery's own deadline, or its `created_at` plus {@link WEBHOOK_DELIVERY_DEADLINE_MS}. */
  readonly deadline: Date;
  /** A source of numbers in [0, 1), such as `Math.random`; injected so tests can fix it. */
  readonly random: () => number;
}

/** Whether `statusCode` is one of the range from `min` to `max`, both included. */
function isWithin(
  statusCode: number,
  min: number,
  max: number,
): boolean {
  return statusCode >= min && statusCode <= max;
}

/** Whether a status is worth trying again: a 408, a 429 or a 5xx. */
function isRetryableStatus(statusCode: number): boolean {
  return statusCode === HTTP_REQUEST_TIMEOUT
    || statusCode === HTTP_TOO_MANY_REQUESTS
    || isWithin(
      statusCode,
      HTTP_SERVER_ERROR_MIN,
      HTTP_SERVER_ERROR_MAX,
    );
}

/**
 * Returns the deadline of a webhook delivery written at `createdAt`: 24 hours later.
 *
 * @param createdAt - When the delivery was written.
 */
export function webhookDeliveryDeadline(createdAt: Date): Date {
  return new Date(createdAt.getTime() + WEBHOOK_DELIVERY_DEADLINE_MS);
}

/** The attempt limit and the deadline a manual attempt gives a webhook delivery. */
export interface ManualAttemptRenewal {
  /** The highest attempt number the delivery may reach. */
  readonly attemptLimit: number;
  /** The last moment a retry of the delivery may be due. */
  readonly deadline: Date;
}

/**
 * Returns the attempt limit and the deadline of a webhook delivery that a manual attempt renews.
 *
 * @remarks
 * A manual attempt gives the delivery exactly one more post and a fresh 24 hours: the limit is the
 * attempts already made plus one, and the deadline {@link WEBHOOK_DELIVERY_DEADLINE_MS} after the
 * renewal. Both replace `WEBHOOK_MAX_ATTEMPTS` and `created_at` plus 24 hours for that delivery, so a
 * retryable failure of the manual post fails it as `attempts_exhausted` rather than retrying it.
 *
 * @param attempts - The attempts the delivery has recorded so far.
 * @param now - When the manual attempt is asked for.
 */
export function manualAttemptRenewal(
  attempts: number,
  now: Date,
): ManualAttemptRenewal {
  return {
    attemptLimit: attempts + 1,
    deadline: new Date(now.getTime() + WEBHOOK_DELIVERY_DEADLINE_MS),
  };
}

/**
 * Returns how long, in milliseconds, a `Retry-After` header asks to wait, or `null` when it does not
 * parse.
 *
 * @remarks
 * Both forms of RFC 9110 are read: delta seconds (`120`), and an HTTP date in the IMF-fixdate form
 * (`Wed, 21 Oct 2026 07:28:00 GMT`), taken relative to `now`; a date already past asks for no wait.
 * Anything else, the obsolete date forms included, is `null`, so the caller falls back to backoff.
 *
 * @param value - The header as received.
 * @param now - The time a date is measured from.
 */
export function parseRetryAfterMs(
  value: string,
  now: Date,
): number | null {
  const trimmed = value.trim();

  if (DELTA_SECONDS_PATTERN.test(trimmed)) {
    const delayMs = Number(trimmed) * MS_PER_SECOND;

    return Number.isSafeInteger(delayMs) ? delayMs : null;
  }

  if (!IMF_FIXDATE_PATTERN.test(trimmed)) {
    return null;
  }

  const at = Date.parse(trimmed);

  if (Number.isNaN(at)) {
    return null;
  }

  return Math.max(
    0,
    at - now.getTime(),
  );
}

/** The status of an attempt, or `null` when none arrived. */
function statusCodeOf(result: WebhookAttemptResult): number | null {
  return result.kind === 'response' ? result.statusCode : null;
}

/** Why an attempt that did not get a 2xx did not succeed. */
function attemptReasonOf(result: WebhookAttemptResult): string {
  return result.kind === 'response' ? `http_${result.statusCode}` : result.kind;
}

/** Whether a result that is not a 2xx is worth trying again. */
function isRetryable(result: WebhookAttemptResult): boolean {
  if (result.kind === 'response') {
    return isRetryableStatus(result.statusCode);
  }

  return result.kind !== 'blocked_address';
}

/** How long to wait before the next attempt: what `Retry-After` asks, or backoff with full jitter when it is absent or does not parse. */
function retryDelayMs(outcome: WebhookAttemptOutcome): number {
  const retryAfter = outcome.result.kind === 'response' ? outcome.result.retryAfter : null;

  const asked = retryAfter === null ? null : parseRetryAfterMs(
    retryAfter,
    outcome.now,
  );

  return asked ?? backoffDelayMs(
    outcome.policy,
    outcome.attempt,
    outcome.random,
  );
}

/**
 * Decides what follows one attempt of a webhook delivery: delivered, retried at a time, or failed.
 *
 * @remarks
 * A 2xx is delivered. A 408, a 429, a 5xx, a timeout and a connection error are retried, after what
 * `Retry-After` asks when it parses, after exponential backoff with full jitter otherwise. Any other
 * status, a 3xx included, fails at once as `http_<code>`, and a blocked address as `blocked_address`.
 * A retry fails instead as `attempts_exhausted` once `policy.maxAttempts` attempts were made, and as
 * `expired` when it would be due at or after `deadline`, whether the delay came from backoff or from
 * `Retry-After`.
 */
export function decideAfterWebhookAttempt(outcome: WebhookAttemptOutcome): WebhookDeliveryDecision {
  const { result } = outcome;

  if (
    result.kind === 'response'
    && isWithin(
      result.statusCode,
      HTTP_OK_MIN,
      HTTP_OK_MAX,
    )
  ) {
    return {
      action: 'delivered',
      statusCode: result.statusCode,
      attemptReason: null,
    };
  }

  const statusCode = statusCodeOf(result);
  const attemptReason = attemptReasonOf(result);

  if (!isRetryable(result)) {
    return {
      action: 'failed',
      reason: attemptReason,
      statusCode,
      attemptReason,
    };
  }

  if (outcome.attempt >= outcome.policy.maxAttempts) {
    return {
      action: 'failed',
      reason: 'attempts_exhausted',
      statusCode,
      attemptReason,
    };
  }

  const at = new Date(outcome.now.getTime() + retryDelayMs(outcome));

  if (isExpired(
    outcome.deadline,
    at,
  )) {
    return {
      action: 'failed',
      reason: 'expired',
      statusCode,
      attemptReason,
    };
  }

  return {
    action: 'retry',
    at,
    statusCode,
    attemptReason,
  };
}
