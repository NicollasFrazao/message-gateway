/** The machine-readable reason a domain rule refused its input. */
type DomainErrorCode =
  | 'invalid_recipient'
  | 'invalid_content'
  | 'invalid_message'
  | 'invalid_route_plan'
  | 'illegal_transition'
  | 'invalid_account'
  | 'invalid_opt_out'
  | 'invalid_idempotency_key'
  | 'invalid_message_batch'
  | 'invalid_webhook_url'
  | 'invalid_webhook';

/**
 * Base class of every error the domain throws, so a caller can tell a broken rule from a bug.
 *
 * @remarks
 * `code` is stable and meant for callers to branch on (an HTTP layer maps it to a status); the
 * message is for people and may change.
 */
export class DomainError extends Error {
  /** What kind of rule was broken. */
  readonly code: DomainErrorCode;

  constructor(
    code: DomainErrorCode,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/** A recipient that does not parse for its channel: a malformed e-mail address, phone number or device token. */
export class InvalidRecipientError extends DomainError {
  constructor(message: string) {
    super(
      'invalid_recipient',
      message,
    );
  }
}

/** Message content that is missing a field, too long, or not of the shape its channel takes. */
export class InvalidContentError extends DomainError {
  constructor(message: string) {
    super(
      'invalid_content',
      message,
    );
  }
}

/** A message whose envelope is wrong: id, account, schedule, expiry, metadata or webhook ids. */
export class InvalidMessageError extends DomainError {
  constructor(message: string) {
    super(
      'invalid_message',
      message,
    );
  }
}

/**
 * An expiry a message cannot have: not a valid date, or not after the time the message is due.
 *
 * @remarks
 * A kind of {@link InvalidMessageError}, apart so a caller can point at the `expiresAt` it refuses.
 */
export class InvalidExpiryError extends InvalidMessageError {}

/** A route plan with no provider, or with a provider listed twice. */
export class InvalidRoutePlanError extends DomainError {
  constructor(message: string) {
    super(
      'invalid_route_plan',
      message,
    );
  }
}

/** A status change the delivery state machine does not allow. */
export class IllegalTransitionError extends DomainError {
  /** The status the message was in. */
  readonly from: string;

  /** The status it was asked to move to. */
  readonly to: string;

  constructor(
    from: string,
    to: string,
  ) {
    super(
      'illegal_transition',
      `a message cannot move from ${from} to ${to}`,
    );

    this.from = from;
    this.to = to;
  }
}

/** An account whose id, name or rate limit breaks its rules. */
export class InvalidAccountError extends DomainError {
  constructor(message: string) {
    super(
      'invalid_account',
      message,
    );
  }
}

/** An opt-out whose id or account id breaks its rules. */
export class InvalidOptOutError extends DomainError {
  constructor(message: string) {
    super(
      'invalid_opt_out',
      message,
    );
  }
}

/** An idempotency key that is empty or longer than its limit. */
export class InvalidIdempotencyKeyError extends DomainError {
  constructor(message: string) {
    super(
      'invalid_idempotency_key',
      message,
    );
  }
}

/** A batch with no item, too many items, or results that do not match its items. */
export class InvalidMessageBatchError extends DomainError {
  constructor(message: string) {
    super(
      'invalid_message_batch',
      message,
    );
  }
}

/** A webhook URL that does not parse, is not `https`, carries user info or a fragment, or is too long. */
export class InvalidWebhookUrlError extends DomainError {
  constructor(message: string) {
    super(
      'invalid_webhook_url',
      message,
    );
  }
}

/** A webhook whose id, account, events, secrets or dates break its rules. */
export class InvalidWebhookError extends DomainError {
  constructor(message: string) {
    super(
      'invalid_webhook',
      message,
    );
  }
}
