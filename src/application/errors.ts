/** The machine-readable reason a use case refused a request. */
export type ApplicationErrorCode =
  | 'unauthenticated'
  | 'not_found'
  | 'delivery_not_failed'
  | 'idempotency_key_in_flight'
  | 'idempotency_key_reused'
  | 'invalid_signature'
  | 'precondition_failed'
  | 'unknown_webhook'
  | 'validation_failed'
  | 'webhook_limit_reached'
  | 'webhook_url_not_allowed';

/**
 * An error a use case throws for a request it refuses, as opposed to a broken domain rule or a bug.
 *
 * @remarks
 * `code` is stable and meant for callers to branch on (the HTTP layer maps it to a status); the
 * message is for people and may change. `field`, when set, is the camelCase path into the request of
 * the value refused, such as `webhookIds/2`, so the HTTP layer can point at it.
 */
export class ApplicationError extends Error {
  readonly code: ApplicationErrorCode;

  readonly field: string | null;

  constructor(
    code: ApplicationErrorCode,
    message: string,
    field: string | null = null,
  ) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.field = field;
  }
}

/**
 * A webhook id a submission names that is not an enabled, live webhook of the account: unknown,
 * another account's, deleted or disabled.
 */
export class UnknownWebhookError extends ApplicationError {
  constructor(
    id: string,
    index: number,
  ) {
    super(
      'unknown_webhook',
      `webhook ${id} is not an enabled webhook of the account`,
      `webhookIds/${index}`,
    );
  }
}

/**
 * An expiry a submission names that is not after the time its message is due: its `scheduledAt`, or
 * now without one.
 *
 * @remarks
 * The domain's {@link InvalidExpiryError}, pointed at the field it refuses, as a request validation
 * error is.
 */
export class InvalidExpiresAtError extends ApplicationError {
  constructor(message: string) {
    super(
      'validation_failed',
      message,
      'expiresAt',
    );
  }
}

/** Another request with the same idempotency key is still being processed; retrying shortly is safe. */
export class IdempotencyKeyInFlightError extends ApplicationError {
  constructor() {
    super(
      'idempotency_key_in_flight',
      'a request with this idempotency key is in progress; retry shortly',
    );
  }
}

/** An idempotency key used again for a request that asks for something else. */
export class IdempotencyKeyReusedError extends ApplicationError {
  constructor() {
    super(
      'idempotency_key_reused',
      'this idempotency key was used for a different request',
    );
  }
}

/**
 * The store behind the rate limits did not answer, so no decision was made.
 *
 * @remarks
 * Not an {@link ApplicationError}: the request is not refused. The caller decides what an unknown
 * limit means (ADR 0006: the API lets the request through and logs it). The store's own error is the
 * `cause`.
 */
export class RateLimiterUnavailableError extends Error {
  constructor(cause: unknown) {
    super(
      'the rate limiter is unavailable',
      { cause },
    );

    this.name = new.target.name;
  }
}

/**
 * The store behind the circuit breakers did not answer, so no breaker was read or recorded.
 *
 * @remarks
 * Not an {@link ApplicationError}: no request is refused. Delivery treats every breaker as closed
 * while the store is unavailable, and fails open (ADR 0013). The store's own error is the `cause`.
 */
export class BreakerStoreUnavailableError extends Error {
  constructor(cause: unknown) {
    super(
      'the circuit breaker store is unavailable',
      { cause },
    );

    this.name = new.target.name;
  }
}
