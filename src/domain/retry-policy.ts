/** How often, how far apart and until when a message is retried. */
export interface RetryPolicy {
  /** The cap on the delay before the first retry; each later one doubles it. */
  baseDelayMs: number;
  /** The cap on any delay, however many attempts came before. */
  maxDelayMs: number;
  /** The most attempts a message gets, the first one included. */
  maxAttempts: number;
}

/**
 * What a provider answered to an attempt.
 *
 * @remarks
 * The failure kinds are those the simulated providers produce (ADR 0003): a transient error and a
 * timeout are worth trying again, a permanent error is not.
 */
export type ProviderResult =
  | {
    readonly kind: 'accepted';
    /** The provider's own id of the message, which its status callbacks name it by. */
    readonly providerMessageId: string;
  }
  | {
    readonly kind: 'transient_error';
    readonly reason: string;
  }
  | { readonly kind: 'timeout' }
  | {
    readonly kind: 'permanent_error';
    readonly reason: string;
  };

/** How an attempt's result bears on the message: done, worth retrying, or never going to work. */
type ResultClass = 'accepted' | 'retryable' | 'permanent';

/** What to do with a message after an attempt. */
export type RetryDecision =
  | {
    readonly action: 'complete';
    /** The id the provider gave the message when it accepted it. */
    readonly providerMessageId: string;
  }
  | {
    readonly action: 'retry';
    readonly at: Date;
  }
  | {
    readonly action: 'fail';
    readonly reason: 'permanent_error' | 'attempts_exhausted' | 'expired';
  };

/** What {@link decideAfterAttempt} weighs. */
export interface AttemptOutcome {
  policy: RetryPolicy;
  result: ProviderResult;
  /** The number of the attempt that produced `result`, from 1. */
  attempt: number;
  now: Date;
  /** The deadline after which the message fails as expired instead of being tried again. */
  expiresAt: Date;
  /** A source of numbers in [0, 1), such as `Math.random`; injected so tests can fix it. */
  random: () => number;
}

/** Sorts a provider's answer into accepted, retryable or permanent. */
export function classifyResult(result: ProviderResult): ResultClass {
  switch (result.kind) {
    case 'accepted':
      return 'accepted';
    case 'transient_error':
    case 'timeout':
      return 'retryable';
    case 'permanent_error':
      return 'permanent';
  }
}

/**
 * Computes the delay before retrying after attempt `attempt`, with exponential backoff and full jitter.
 *
 * @remarks
 * The cap grows as `baseDelayMs * 2^(attempt - 1)`, up to `maxDelayMs`, and the delay is drawn
 * uniformly between 0 and the cap. Full jitter spreads the retries of messages that failed together,
 * so a provider coming back is not hit by all of them at once.
 *
 * @param policy - The base delay and the cap.
 * @param attempt - The number of the attempt that just failed, from 1.
 * @param random - A source of numbers in [0, 1).
 */
export function backoffDelayMs(
  policy: RetryPolicy,
  attempt: number,
  random: () => number,
): number {
  const cap = Math.min(
    policy.maxDelayMs,
    policy.baseDelayMs * 2 ** (attempt - 1),
  );

  return Math.floor(random() * cap);
}

/** Tells whether a message whose deadline is `expiresAt` has expired at `now`. */
export function isExpired(
  expiresAt: Date,
  now: Date,
): boolean {
  return now.getTime() >= expiresAt.getTime();
}

/**
 * Decides what follows an attempt: the message is done, is retried at a given time, or fails.
 *
 * @remarks
 * Only a retryable result retries, and only while attempts remain and the retry would happen before
 * the deadline; a retry that would land after it fails the message as expired now rather than later.
 */
export function decideAfterAttempt(outcome: AttemptOutcome): RetryDecision {
  if (outcome.result.kind === 'accepted') {
    return {
      action: 'complete',
      providerMessageId: outcome.result.providerMessageId,
    };
  }

  const resultClass = classifyResult(outcome.result);

  if (resultClass === 'permanent') {
    return {
      action: 'fail',
      reason: 'permanent_error',
    };
  }

  if (outcome.attempt >= outcome.policy.maxAttempts) {
    return {
      action: 'fail',
      reason: 'attempts_exhausted',
    };
  }

  const retryAt = new Date(outcome.now.getTime() + backoffDelayMs(
    outcome.policy,
    outcome.attempt,
    outcome.random,
  ));

  if (isExpired(
    outcome.expiresAt,
    retryAt,
  )) {
    return {
      action: 'fail',
      reason: 'expired',
    };
  }

  return {
    action: 'retry',
    at: retryAt,
  };
}
