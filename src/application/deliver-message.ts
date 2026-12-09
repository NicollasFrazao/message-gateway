import type { BulkheadSlot, Bulkheads } from './bulkheads.js';
import type { Channel } from '../domain/channel.js';
import type { CircuitBreaker } from '../domain/circuit-breaker.js';
import { BreakerStoreUnavailableError } from './errors.js';
import type { Message } from '../domain/message.js';
import type { ProviderResult, RetryPolicy } from '../domain/retry-policy.js';
import { classifyResult, decideAfterAttempt, isExpired } from '../domain/retry-policy.js';
import type { RoutePlan } from '../domain/routing.js';
import { nextProvider } from '../domain/routing.js';
import type {
  BreakerOutcome,
  BreakerStore,
  ClaimedDelivery,
  Clock,
  DeliveryScope,
  DeliveryUnitOfWork,
  DeliveryVerdict,
  MessageKey,
  Provider,
  ProviderResponse,
} from './ports.js';

const MS_PER_SECOND = 1000;

/** The reason a message fails with when its deadline passes before it is sent. */
const EXPIRED = 'expired';

const ACK: DeliveryVerdict = { kind: 'ack' };

/** The breakers while their store is unavailable: none, so every provider counts as closed (ADR 0013). */
const NO_BREAKERS: ReadonlyMap<string, CircuitBreaker> = new Map();

/** What {@link deliverMessage} needs. */
export interface DeliveryDependencies {
  readonly unitOfWork: DeliveryUnitOfWork;
  /** Every provider the route plans name, by name. */
  readonly providers: ReadonlyMap<string, Provider>;
  /** The providers of each channel, in the order they are tried. */
  readonly routePlans: ReadonlyMap<Channel, RoutePlan>;
  readonly clock: Clock;
  /** The circuit breaker of every provider, shared with every other worker. */
  readonly breakers: BreakerStore;
  /**
   * Hears each time the breaker store did not answer and delivery went on as if every breaker were
   * closed, such as to log it.
   */
  readonly onBreakersUnavailable: (error: BreakerStoreUnavailableError) => void;
  /** The most calls each provider may have in flight in this worker (ADR 0008). */
  readonly bulkheads: Bulkheads;
  /** How long a message whose provider is at its limit waits in the queue before it is claimed again. */
  readonly bulkheadRetryDelayMs: number;
  /** How often, how far apart and until when a message is retried. */
  readonly retryPolicy: RetryPolicy;
  /** How long after it is due, its schedule or its acceptance, a message may still be sent. */
  readonly messageTtlSeconds: number;
  /** A source of numbers in [0, 1) for the backoff's jitter, such as `Math.random`. */
  readonly random: () => number;
}

/** An attempt committed as `sending`, ready to be sent to its provider. */
interface PendingAttempt {
  readonly kind: 'attempt';
  readonly message: Message;
  /** The number of the attempt, from 1. */
  readonly attempt: number;
  readonly provider: string;
}

/**
 * The slot of a provider's bulkhead one delivery took, if any, kept outside its transaction so it is
 * given back however the delivery ends, a failed commit included.
 */
interface HeldSlot {
  slot: BulkheadSlot | null;
}

/** What the first step of a delivery found: an attempt to make, or a verdict without one. */
type Preparation =
  | PendingAttempt
  | {
    readonly kind: 'verdict';
    readonly verdict: DeliveryVerdict;
  };

/**
 * Computes when a message stops being worth sending: `messageTtlSeconds` after it is due.
 *
 * @remarks
 * A scheduled message is due at its schedule, any other at its acceptance.
 */
function expiryOf(
  message: Message,
  messageTtlSeconds: number,
): Date {
  const due = message.scheduledAt ?? message.acceptedAt;

  return new Date(due.getTime() + messageTtlSeconds * MS_PER_SECOND);
}

/** Builds the idempotency key of an attempt: the same attempt always sends with the same key. */
function idempotencyKeyOf(
  messageId: string,
  attempt: number,
): string {
  return `${messageId}:${attempt}`;
}

/** Returns a verdict that ends the step without an attempt. */
function verdict(value: DeliveryVerdict): Preparation {
  return {
    kind: 'verdict',
    verdict: value,
  };
}

/** Takes a slot of `provider`'s bulkhead into `held`, and tells whether there was one free. */
function takeSlot(
  dependencies: DeliveryDependencies,
  provider: string,
  held: HeldSlot,
): boolean {
  held.slot = dependencies.bulkheads.tryAcquire(provider);

  return held.slot !== null;
}

/** Returns the verdict that puts a message back in the queue, untouched, while its provider is at its limit. */
function waitForSlot(dependencies: DeliveryDependencies): Preparation {
  return verdict({
    kind: 'release',
    at: new Date(dependencies.clock.now().getTime() + dependencies.bulkheadRetryDelayMs),
  });
}

/**
 * Reads the breakers of `plan`, or none, so every provider counts as closed, when their store does not
 * answer.
 *
 * @throws Whatever the store throws other than {@link BreakerStoreUnavailableError}.
 */
async function readBreakers(
  dependencies: DeliveryDependencies,
  plan: RoutePlan,
): Promise<ReadonlyMap<string, CircuitBreaker>> {
  try {
    return await dependencies.breakers.read(plan);
  } catch (error) {
    if (!(error instanceof BreakerStoreUnavailableError)) {
      throw error;
    }

    dependencies.onBreakersUnavailable(error);

    return NO_BREAKERS;
  }
}

/**
 * Records the outcome of a call on the provider's breaker; an unavailable store is reported and
 * otherwise ignored, as the outcome of one call is not worth failing a delivery for.
 *
 * @throws Whatever the store throws other than {@link BreakerStoreUnavailableError}.
 */
async function recordOutcome(
  dependencies: DeliveryDependencies,
  provider: string,
  outcome: BreakerOutcome,
): Promise<void> {
  try {
    await dependencies.breakers.record(
      provider,
      outcome,
      dependencies.clock.now(),
    );
  } catch (error) {
    if (!(error instanceof BreakerStoreUnavailableError)) {
      throw error;
    }

    dependencies.onBreakersUnavailable(error);
  }
}

/**
 * Tells how a provider's answer bears on its breaker, or `null` when it does not.
 *
 * @remarks
 * A permanent error is about the message, such as a recipient that does not exist, and the provider
 * answered it: a success for the breaker. A rate-limited call was not attempted, so it says nothing.
 */
function breakerOutcomeOf(response: ProviderResponse): BreakerOutcome | null {
  if (response.kind === 'rate_limited') {
    return null;
  }

  return classifyResult(response) === 'retryable' ? 'failure' : 'success';
}

/** Returns the earliest time one of `providers`' open breakers lets a probe through, or `null` when none is open. */
function earliestCooldownEnd(
  providers: readonly string[],
  breakers: ReadonlyMap<string, CircuitBreaker>,
): Date | null {
  const ends = providers
    .map((provider) => breakers.get(provider)?.cooldownEndsAt()?.getTime())
    .filter((end) => end !== undefined);

  return ends.length === 0 ? null : new Date(Math.min(...ends));
}

/**
 * Starts a new attempt at a queued message, or fails it when its deadline has passed.
 *
 * @throws {@link Error} When the message's channel has no route plan.
 */
async function startAttempt(
  dependencies: DeliveryDependencies,
  scope: DeliveryScope,
  message: Message,
  held: HeldSlot,
): Promise<Preparation> {
  const now = dependencies.clock.now();

  if (isExpired(
    expiryOf(
      message,
      dependencies.messageTtlSeconds,
    ),
    now,
  )) {
    message.fail(
      now,
      EXPIRED,
    );

    await scope.save(message);

    return verdict(ACK);
  }

  const plan = dependencies.routePlans.get(message.channel);

  if (plan === undefined) {
    throw new Error(`no route plan for ${message.channel}`);
  }

  const breakers = await readBreakers(
    dependencies,
    plan,
  );

  const choice = nextProvider(
    plan,
    message.lastProvider === null ? [] : [message.lastProvider],
    breakers,
    now,
  );

  if (choice.kind === 'none') {
    // No attempt is started, so none is counted against the message.
    return verdict({
      kind: 'retry_later',
      at: earliestCooldownEnd(
        choice.openProviders,
        breakers,
      ) ?? new Date(now.getTime() + dependencies.retryPolicy.baseDelayMs),
    });
  }

  // Before any status change: a message whose provider is full waits in the queue as it was.
  if (!takeSlot(
    dependencies,
    choice.provider,
    held,
  )) {
    return waitForSlot(dependencies);
  }

  message.startAttempt(
    now,
    choice.provider,
  );

  await scope.save(message);

  return {
    kind: 'attempt',
    message,
    attempt: message.attempts,
    provider: choice.provider,
  };
}

/**
 * Decides, in the first transaction, what the delivery of a message does: start an attempt, make the
 * one a crash interrupted again, or nothing because the message is done.
 *
 * @throws {@link Error} When the message has no route plan, or is `sending` without a provider.
 */
async function prepare(
  dependencies: DeliveryDependencies,
  scope: DeliveryScope,
  key: MessageKey,
  held: HeldSlot,
): Promise<Preparation> {
  const message = await scope.load(key);

  // An outbox row always has its message; one without is work nobody can do.
  if (message === null) {
    return verdict(ACK);
  }

  if (message.status === 'queued') {
    return startAttempt(
      dependencies,
      scope,
      message,
      held,
    );
  }

  if (message.status !== 'sending') {
    // Sent or final: the work was done, and this is a redelivery.
    return verdict(ACK);
  }

  // A crash after the attempt was committed: the same attempt, with the same
  // key, so a provider that took it the first time does not send it again.
  if (message.lastProvider === null) {
    throw new Error(`message ${message.id} is sending without a provider`);
  }

  if (!takeSlot(
    dependencies,
    message.lastProvider,
    held,
  )) {
    return waitForSlot(dependencies);
  }

  return {
    kind: 'attempt',
    message,
    attempt: message.attempts,
    provider: message.lastProvider,
  };
}

/** Records what the provider answered, and gives the verdict that follows from it. */
function applyResult(
  dependencies: DeliveryDependencies,
  message: Message,
  result: ProviderResult,
): DeliveryVerdict {
  const now = dependencies.clock.now();

  const decision = decideAfterAttempt({
    policy: dependencies.retryPolicy,
    result,
    attempt: message.attempts,
    now,
    expiresAt: expiryOf(
      message,
      dependencies.messageTtlSeconds,
    ),
    random: dependencies.random,
  });

  switch (decision.action) {
    case 'complete': {
      message.markSent(
        now,
        decision.providerMessageId,
      );

      return ACK;
    }

    case 'retry': {
      message.enqueue(
        now,
        result.kind,
      );

      return {
        kind: 'retry_later',
        at: decision.at,
      };
    }

    case 'fail': {
      message.fail(
        now,
        decision.reason,
      );

      return ACK;
    }
  }
}

/**
 * Applies, in the second transaction, the provider's answer to the attempt.
 *
 * @remarks
 * A rate-limited call was not attempted, so the message stays `sending` and the same attempt is made
 * again when the provider expects to take it, unless that is past the deadline. A message no longer
 * in this attempt, because another consumer took it over after the lease ended, is left alone.
 */
async function settle(
  dependencies: DeliveryDependencies,
  scope: DeliveryScope,
  pending: PendingAttempt,
  response: ProviderResponse,
): Promise<DeliveryVerdict> {
  const message = await scope.load({
    messageId: pending.message.id,
    messageCreatedAt: pending.message.acceptedAt,
  });

  if (message === null) {
    return ACK;
  }

  if (
    message.status !== 'sending'
    || message.attempts !== pending.attempt
  ) {
    return message.status === 'queued' ? { kind: 'release' } : ACK;
  }

  if (response.kind === 'rate_limited') {
    if (!isExpired(
      expiryOf(
        message,
        dependencies.messageTtlSeconds,
      ),
      response.retryAt,
    )) {
      return {
        kind: 'retry_later',
        at: response.retryAt,
      };
    }

    message.fail(
      dependencies.clock.now(),
      EXPIRED,
    );

    await scope.save(message);

    return ACK;
  }

  const result = applyResult(
    dependencies,
    message,
    response,
  );

  await scope.save(message);

  return result;
}

/**
 * Sends a pending attempt to its provider and records the outcome on the provider's breaker.
 *
 * @remarks
 * A provider that throws, as when it cannot be reached, is a failure for its breaker.
 *
 * @throws Whatever the provider throws, after recording the failure.
 */
async function send(
  dependencies: DeliveryDependencies,
  provider: Provider,
  pending: PendingAttempt,
): Promise<ProviderResponse> {
  const { message } = pending;
  let response: ProviderResponse;

  try {
    response = await provider.send({
      messageId: message.id,
      idempotencyKey: idempotencyKeyOf(
        message.id,
        pending.attempt,
      ),
      channel: message.channel,
      recipient: message.recipient.value,
      content: message.content,
    });
  } catch (error) {
    await recordOutcome(
      dependencies,
      provider.name,
      'failure',
    );

    throw error;
  }

  const outcome = breakerOutcomeOf(response);

  if (outcome !== null) {
    await recordOutcome(
      dependencies,
      provider.name,
      outcome,
    );
  }

  return response;
}

/**
 * Delivers one claimed message: starts or resumes its attempt, calls the provider, and records the
 * outcome, returning what becomes of its outbox row.
 *
 * @remarks
 * Idempotent, as at-least-once delivery requires (ADR 0007). A message already `sent` or final is
 * acknowledged without calling a provider. A `queued` one starts a new attempt, committed as
 * `sending` before the call; a `sending` one, left so by a crash, makes that same attempt again with
 * the same idempotency key, `messageId:attempt`, which the provider deduplicates. No transaction is
 * open during the call. After it, the result is applied in a second transaction, committed before the
 * verdict reaches the queue: `sent` acknowledges, a retry puts the message back to `queued` and makes
 * the row due at the backoff's time, and a give-up (`permanent_error`, `attempts_exhausted`,
 * `expired`) fails it and acknowledges.
 *
 * A new attempt goes to the first provider of the plan whose circuit breaker allows a call, moving
 * past the one just tried. Each call's outcome is recorded on its provider's breaker, shared by every
 * worker. When every breaker is open, no attempt is started and the row is due again when the first
 * cooldown ends. While the breaker store does not answer, every breaker counts as closed (ADR 0013).
 *
 * Each call holds a slot of its provider's bulkhead, from before the attempt is committed until the
 * provider has answered or thrown and the outcome is recorded on its breaker. A provider with every
 * slot taken leaves the message as it was and returns `release`, due again after
 * `bulkheadRetryDelayMs`, without counting an attempt: the message waits in the queue while the other
 * providers' messages keep flowing (ADR 0008).
 *
 * @param dependencies - The unit of work, the providers, their route plans, breakers and bulkheads, the clock, the retry policy and the TTL.
 * @param delivery - The claimed outbox row.
 *
 * @returns The verdict on the row.
 *
 * @throws {@link Error} When the message's channel has no route plan, or its provider is not configured.
 * @throws Whatever the store or the provider throws; the queue then retries the row, and the message stays as last committed.
 */
export async function deliverMessage(
  dependencies: DeliveryDependencies,
  delivery: ClaimedDelivery,
): Promise<DeliveryVerdict> {
  const held: HeldSlot = { slot: null };

  try {
    const preparation = await dependencies.unitOfWork.run(async (scope) => prepare(
      dependencies,
      scope,
      delivery,
      held,
    ));

    if (preparation.kind === 'verdict') {
      return preparation.verdict;
    }

    const provider = dependencies.providers.get(preparation.provider);

    if (provider === undefined) {
      throw new Error(`provider ${preparation.provider} is not configured`);
    }

    const response = await send(
      dependencies,
      provider,
      preparation,
    );

    // The call has answered: its slot is free for the next one while this result is recorded.
    held.slot?.release();

    return await dependencies.unitOfWork.run(async (scope) => settle(
      dependencies,
      scope,
      preparation,
      response,
    ));
  } finally {
    held.slot?.release();
  }
}
