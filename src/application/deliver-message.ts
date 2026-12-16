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
import { writeWebhookDeliveries, type WebhookFanOutDependencies } from './webhook-fan-out.js';

const MS_PER_SECOND = 1000;

/** The reason a message fails with when its deadline passes before it is sent. */
const EXPIRED = 'expired';

const ACK: DeliveryVerdict = { kind: 'ack' };

/** The breakers while their store is unavailable: none, so every provider counts as closed (ADR 0013). */
const NO_BREAKERS: ReadonlyMap<string, CircuitBreaker> = new Map();

/**
 * What {@link deliverMessages} needs.
 *
 * @remarks
 * `ids`, `metrics` and `onWebhookSkipped` serve the deliveries the status events owe their webhooks.
 */
export interface DeliveryDependencies extends WebhookFanOutDependencies {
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
  /** How long after one delivery of a batch failed on its own, such as its provider throwing, its row is due again. */
  readonly failureRetryDelayMs: number;
  /** Told about each delivery of a batch that failed on its own, such as to log it; it must not throw. */
  readonly onDeliveryFailed: (
    delivery: ClaimedDelivery,
    error: unknown,
  ) => void;
}

/** One delivery of a batch on its way through the phases: its claim, and the bulkhead slot it holds. */
interface DeliveryRun {
  readonly delivery: ClaimedDelivery;
  /**
   * The slot of a provider's bulkhead the delivery took, if any, kept outside the transactions so it is
   * given back however the delivery ends, a failed commit included.
   */
  slot: BulkheadSlot | null;
}

/** An attempt committed as `sending`, ready to be sent to its provider. */
interface PendingAttempt {
  readonly kind: 'attempt';
  readonly message: Message;
  /** The number of the attempt, from 1. */
  readonly attempt: number;
  readonly provider: string;
}

/** A verdict reached without a call, or without a second transaction. */
interface Decided {
  readonly kind: 'verdict';
  readonly verdict: DeliveryVerdict;
}

/** What the first phase found for one delivery: an attempt to make, or a verdict without one. */
type Preparation = PendingAttempt | Decided;

/** A delivery of the batch and what the first phase found for it. */
interface Prepared {
  readonly run: DeliveryRun;
  readonly preparation: Preparation;
}

/** An attempt its provider answered, waiting for the second transaction to apply the answer. */
interface Answered {
  readonly kind: 'answered';
  readonly run: DeliveryRun;
  readonly pending: PendingAttempt;
  readonly response: ProviderResponse;
}

/** What the call phase left of one delivery: a verdict already, or an answer to apply. */
type CallOutcome = Answered | Decided;

/** What the first phase shares across the deliveries of one batch. */
interface PreparationContext {
  readonly dependencies: DeliveryDependencies;
  /** The breakers of each channel's plan, read once per batch. */
  readonly breakers: Map<Channel, Promise<ReadonlyMap<string, CircuitBreaker>>>;
  /** The messages the phase changed, saved together before it commits. */
  readonly changed: Message[];
}

/**
 * Computes when a message stops being worth sending: its own `expiresAt` or `messageTtlSeconds` after
 * it is due, whichever comes first.
 *
 * @remarks
 * A scheduled message is due at its schedule, any other at its acceptance. A message without
 * `expiresAt` has only the global deadline.
 */
function expiryOf(
  message: Message,
  messageTtlSeconds: number,
): Date {
  const due = message.scheduledAt ?? message.acceptedAt;
  const deadline = due.getTime() + messageTtlSeconds * MS_PER_SECOND;

  if (message.expiresAt === null) {
    return new Date(deadline);
  }

  return new Date(Math.min(
    deadline,
    message.expiresAt.getTime(),
  ));
}

/** Builds the idempotency key of an attempt: the same attempt always sends with the same key. */
function idempotencyKeyOf(
  messageId: string,
  attempt: number,
): string {
  return `${messageId}:${attempt}`;
}

/** Returns the key a loaded message is stored under. */
function keyOf(message: Message): MessageKey {
  return {
    messageId: message.id,
    messageCreatedAt: message.acceptedAt,
  };
}

/** Returns a verdict that ends the delivery without a further step. */
function decided(verdict: DeliveryVerdict): Decided {
  return {
    kind: 'verdict',
    verdict,
  };
}

/**
 * Reports a delivery that failed on its own and returns its `retry_later`, so the other deliveries of
 * the batch keep their own verdicts.
 */
function failed(
  dependencies: DeliveryDependencies,
  run: DeliveryRun,
  error: unknown,
): Decided {
  run.slot?.release();

  dependencies.onDeliveryFailed(
    run.delivery,
    error,
  );

  return decided({
    kind: 'retry_later',
    at: new Date(dependencies.clock.now().getTime() + dependencies.failureRetryDelayMs),
  });
}

/** Takes a slot of `provider`'s bulkhead for `run`, and tells whether there was one free. */
function takeSlot(
  dependencies: DeliveryDependencies,
  provider: string,
  run: DeliveryRun,
): boolean {
  run.slot = dependencies.bulkheads.tryAcquire(provider);

  return run.slot !== null;
}

/** Returns the verdict that puts a message back in the queue, untouched, while its provider is at its limit. */
function waitForSlot(dependencies: DeliveryDependencies): Decided {
  return decided({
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
 * Returns the breakers of `plan`, read once for every delivery of the batch on its channel.
 *
 * @throws Whatever the store throws other than {@link BreakerStoreUnavailableError}.
 */
async function breakersOf(
  context: PreparationContext,
  plan: RoutePlan,
): Promise<ReadonlyMap<string, CircuitBreaker>> {
  let breakers = context.breakers.get(plan.channel);

  if (breakers === undefined) {
    breakers = readBreakers(
      context.dependencies,
      plan,
    );

    context.breakers.set(
      plan.channel,
      breakers,
    );
  }

  return breakers;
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
  context: PreparationContext,
  message: Message,
  run: DeliveryRun,
): Promise<Preparation> {
  const { dependencies } = context;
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

    context.changed.push(message);

    return decided(ACK);
  }

  const plan = dependencies.routePlans.get(message.channel);

  if (plan === undefined) {
    throw new Error(`no route plan for ${message.channel}`);
  }

  const breakers = await breakersOf(
    context,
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
    return decided({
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
    run,
  )) {
    return waitForSlot(dependencies);
  }

  message.startAttempt(
    now,
    choice.provider,
  );

  context.changed.push(message);

  return {
    kind: 'attempt',
    message,
    attempt: message.attempts,
    provider: choice.provider,
  };
}

/**
 * Decides, in the first transaction, what the delivery of a loaded message does: start an attempt,
 * make the one a crash interrupted again, or nothing because the message is done.
 *
 * @throws {@link Error} When the message has no route plan, or is `sending` without a provider.
 */
async function prepare(
  context: PreparationContext,
  message: Message | null,
  run: DeliveryRun,
): Promise<Preparation> {
  // An outbox row always has its message; one without is work nobody can do.
  if (message === null) {
    return decided(ACK);
  }

  if (message.status === 'queued') {
    return startAttempt(
      context,
      message,
      run,
    );
  }

  if (message.status !== 'sending') {
    // Sent or final: the work was done, and this is a redelivery.
    return decided(ACK);
  }

  // A crash after the attempt was committed: the same attempt, with the same
  // key, so a provider that took it the first time does not send it again.
  if (message.lastProvider === null) {
    throw new Error(`message ${message.id} is sending without a provider`);
  }

  if (!takeSlot(
    context.dependencies,
    message.lastProvider,
    run,
  )) {
    return waitForSlot(context.dependencies);
  }

  return {
    kind: 'attempt',
    message,
    attempt: message.attempts,
    provider: message.lastProvider,
  };
}

/**
 * Runs the first phase in `scope`: loads every message of the batch, prepares each delivery in the
 * batch's order, and saves every message that changed with the webhook deliveries its events owe.
 *
 * @remarks
 * Preparing a delivery reads no store but the breakers, so one that throws is that delivery's own
 * failure, and the transaction goes on for the others.
 *
 * @throws Whatever the store throws.
 */
async function prepareAll(
  dependencies: DeliveryDependencies,
  scope: DeliveryScope,
  runs: readonly DeliveryRun[],
): Promise<Prepared[]> {
  const messages = await scope.loadMany(runs.map(({ delivery }) => ({
    messageId: delivery.messageId,
    messageCreatedAt: delivery.messageCreatedAt,
  })));

  const context: PreparationContext = {
    dependencies,
    breakers: new Map(),
    changed: [],
  };

  const prepared: Prepared[] = [];

  // One after the other, so the bulkhead slots go to the deliveries in the batch's order.
  for (const [
    index,
    run,
  ] of runs.entries()) {
    let preparation: Preparation;

    try {
      preparation = await prepare(
        context,
        messages[index] ?? null,
        run,
      );
    } catch (error) {
      preparation = failed(
        dependencies,
        run,
        error,
      );
    }

    prepared.push({
      run,
      preparation,
    });
  }

  await scope.saveMany(context.changed);

  await writeWebhookDeliveries(
    dependencies,
    scope,
    context.changed,
    dependencies.clock.now(),
  );

  return prepared;
}

/**
 * Returns the provider named `name`.
 *
 * @throws {@link Error} When no provider has that name.
 */
function providerOf(
  dependencies: DeliveryDependencies,
  name: string,
): Provider {
  const provider = dependencies.providers.get(name);

  if (provider === undefined) {
    throw new Error(`provider ${name} is not configured`);
  }

  return provider;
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
 * Runs the second phase for one delivery, with no transaction open: calls the provider of its pending
 * attempt, if any, and gives its slot back once the outcome is recorded on the provider's breaker.
 */
async function call(
  dependencies: DeliveryDependencies,
  prepared: Prepared,
): Promise<CallOutcome> {
  const {
    run,
    preparation,
  } = prepared;

  if (preparation.kind === 'verdict') {
    return preparation;
  }

  try {
    const response = await send(
      dependencies,
      providerOf(
        dependencies,
        preparation.provider,
      ),
      preparation,
    );

    return {
      kind: 'answered',
      run,
      pending: preparation,
      response,
    };
  } catch (error) {
    return failed(
      dependencies,
      run,
      error,
    );
  } finally {
    // The call has answered: its slot is free for the next one while the batch is settled.
    run.slot?.release();
  }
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
 * Applies the provider's answer to the attempt of a reloaded message, adding the message to `changed`
 * when it moved.
 *
 * @remarks
 * A rate-limited call was not attempted, so the message stays `sending` and the same attempt is made
 * again when the provider expects to take it, unless that is past the deadline. A message no longer
 * in this attempt, because another consumer took it over after the lease ended, is left alone.
 *
 * @throws Whatever the message throws when the answer does not apply, such as a provider message id that does not parse.
 */
function settle(
  dependencies: DeliveryDependencies,
  answered: Answered,
  message: Message | null,
  changed: Message[],
): DeliveryVerdict {
  if (message === null) {
    return ACK;
  }

  if (
    message.status !== 'sending'
    || message.attempts !== answered.pending.attempt
  ) {
    return message.status === 'queued' ? { kind: 'release' } : ACK;
  }

  const { response } = answered;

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

    changed.push(message);

    return ACK;
  }

  const verdict = applyResult(
    dependencies,
    message,
    response,
  );

  changed.push(message);

  return verdict;
}

/**
 * Runs the third phase in `scope`: reloads the messages the providers answered for, applies each
 * answer, and saves every message that changed with the webhook deliveries its events owe, giving one
 * verdict per outcome.
 *
 * @remarks
 * Applying an answer reads no store, so one that throws is that delivery's own failure, and the
 * transaction goes on for the others.
 *
 * @throws Whatever the store throws.
 */
async function settleAll(
  dependencies: DeliveryDependencies,
  scope: DeliveryScope,
  outcomes: readonly CallOutcome[],
): Promise<DeliveryVerdict[]> {
  const answered = outcomes.filter((outcome) => outcome.kind === 'answered');
  const messages = await scope.loadMany(answered.map(({ pending }) => keyOf(pending.message)));

  const reloaded = new Map(answered.map((
    outcome,
    index,
  ) => [
    outcome,
    messages[index] ?? null,
  ]));

  const changed: Message[] = [];

  const verdicts = outcomes.map((outcome) => {
    if (outcome.kind === 'verdict') {
      return outcome.verdict;
    }

    try {
      return settle(
        dependencies,
        outcome,
        reloaded.get(outcome) ?? null,
        changed,
      );
    } catch (error) {
      return failed(
        dependencies,
        outcome.run,
        error,
      ).verdict;
    }
  });

  await scope.saveMany(changed);

  await writeWebhookDeliveries(
    dependencies,
    scope,
    changed,
    dependencies.clock.now(),
  );

  return verdicts;
}

/**
 * Delivers the messages of a claimed batch: starts or resumes their attempts, calls their providers,
 * and records the outcomes, returning one verdict per delivery, in the batch's order.
 *
 * @remarks
 * Three phases, whatever the size of the batch (ADR 0015):
 *
 * 1. One transaction loads every message of the batch, locked in key order, prepares each delivery
 * and saves every message that changed. A message already `sent` or final is acknowledged without
 * calling a provider. A `queued` one starts a new attempt, committed as `sending` before the call; a
 * `sending` one, left so by a crash, makes that same attempt again with the same idempotency key,
 * `messageId:attempt`, which the provider deduplicates. A message past its deadline, its own `expiresAt`
 * or `messageTtlSeconds` after it is due, whichever comes first, fails as `expired`.
 * 2. The provider calls run at once, with no transaction open, each holding its bulkhead slot until its
 * outcome is recorded on its breaker.
 * 3. One transaction reloads the attempted messages and applies each answer: `sent` acknowledges, a
 * retry puts the message back to `queued` and makes the row due at the backoff's time, and a give-up
 * (`permanent_error`, `attempts_exhausted`, `expired`) fails it and acknowledges. A message another
 * consumer took over between the phases is left alone.
 *
 * Each transaction also writes the deliveries the status events it records owe their webhooks, after
 * one read of the live webhooks of the batch's accounts and with one write (ADR 0017), so the
 * statements of a transaction stay the same whatever the size of the batch.
 *
 * Both transactions commit before the verdicts reach the queue, so a crash before the queue applies
 * them leaves the rows leased, and the redelivery finds the messages as committed: idempotent, as
 * at-least-once delivery requires (ADR 0007).
 *
 * A new attempt goes to the first provider of the plan whose circuit breaker allows a call, moving
 * past the one just tried. The breakers of each channel are read once per batch, and each call's
 * outcome is recorded on its provider's breaker, shared by every worker. When every breaker is open,
 * no attempt is started and the row is due again when the first cooldown ends. While the breaker store
 * does not answer, every breaker counts as closed (ADR 0013).
 *
 * A provider with every slot of its bulkhead taken leaves the message as it was and returns `release`,
 * due again after `bulkheadRetryDelayMs`, without counting an attempt (ADR 0008).
 *
 * A delivery that fails on its own, such as a provider that throws or is not configured, a channel
 * without a route plan or an error of the breaker store, is reported to `onDeliveryFailed` and gets
 * `retry_later` after `failureRetryDelayMs`; its message stays as last committed, and the other
 * deliveries keep their own verdicts.
 *
 * @param dependencies - The unit of work, the providers, their route plans, breakers and bulkheads, the clock, the retry policy, the TTL and where failures are reported.
 * @param deliveries - The claimed outbox rows of the batch.
 *
 * @returns The verdict on each row, in the order of `deliveries`.
 *
 * @throws Whatever the store throws in either transaction; the queue then retries every row of the batch, and the messages stay as last committed.
 */
export async function deliverMessages(
  dependencies: DeliveryDependencies,
  deliveries: readonly ClaimedDelivery[],
): Promise<DeliveryVerdict[]> {
  const runs: DeliveryRun[] = deliveries.map((delivery) => ({
    delivery,
    slot: null,
  }));

  try {
    const prepared = await dependencies.unitOfWork.run(async (scope) => prepareAll(
      dependencies,
      scope,
      runs,
    ));

    const outcomes = await Promise.all(prepared.map(async (entry) => call(
      dependencies,
      entry,
    )));

    if (outcomes.every((outcome) => outcome.kind === 'verdict')) {
      return outcomes.map((outcome) => outcome.verdict);
    }

    return await dependencies.unitOfWork.run(async (scope) => settleAll(
      dependencies,
      scope,
      outcomes,
    ));
  } finally {
    for (const run of runs) {
      run.slot?.release();
    }
  }
}
