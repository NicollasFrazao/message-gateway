import type pg from 'pg';
import { Bulkheads } from '../../src/application/bulkheads.js';
import { deliverMessages, type DeliveryDependencies } from '../../src/application/deliver-message.js';
import type {
  BreakerStore,
  ConsumeSummary,
  DeliveryBatchHandler,
  Provider,
  QueueIncident,
} from '../../src/application/ports.js';
import { CHANNELS } from '../../src/domain/channel.js';
import { createRoutePlan } from '../../src/domain/routing.js';
import { uuidIdGenerator } from '../../src/infrastructure/crypto-key-generator.js';
import { PostgresDeliveryUnitOfWork } from '../../src/infrastructure/postgres-delivery-unit-of-work.js';
import { PostgresMessageQueue } from '../../src/infrastructure/postgres-message-queue.js';
import { QUEUE_TIMING } from '../contract/message-queue.contract.js';
import type { FakeClock, ManualTimer } from '../support/fakes.js';
import { InMemoryBreakerStore } from '../support/in-memory-breaker-store.js';
import { nextTurn, testWebhookFanOut } from '../support/fakes.js';

/** The shutdown deadline every drain of these tests stops with. */
const SHUTDOWN_DEADLINE_MS = 10_000;

/** How long a message whose provider is at its bulkhead limit waits, in every drain of these tests. */
export const BULKHEAD_RETRY_DELAY_MS = 200;

/** What the drains of one test share: the database, the time, and the providers. */
export interface DrainSetup {
  readonly pool: pg.Pool;
  readonly clock: FakeClock;
  readonly timer: ManualTimer;
  /** The providers; each channel's route plan tries that channel's providers in this order. */
  readonly providers: readonly Provider[];
  /** The bulkhead limit of each provider, by name, in every drain; none unless the test says so. */
  readonly concurrencyLimits?: ReadonlyMap<string, number>;
  /** The deadline of messages; a day unless the test says otherwise. */
  readonly messageTtlSeconds?: number;
  /** The providers' breakers; unless the test says otherwise, ones that never open. */
  readonly breakers?: BreakerStore;
}

/** Breakers whose threshold no test reaches, so the routing is the plan's and the failover alone. */
const NEVER_OPENING = {
  failureThreshold: Number.MAX_SAFE_INTEGER,
  windowMs: 1000,
  cooldownMs: 1000,
};

/** A worker's drain running in the background, as `src/worker.ts` runs it. */
export interface Drain {
  readonly controller: AbortController;
  readonly incidents: QueueIncident[];
  readonly summary: Promise<ConsumeSummary>;
  /** The deliveries the drain's handler has started and not yet finished. */
  readonly inFlight: () => number;
}

/**
 * The dependencies of {@link deliverMessages} over `setup`, with no jitter: every retry is due at once.
 * Each call builds bulkheads of its own, as each worker has.
 */
export function deliveryDependencies(setup: DrainSetup): DeliveryDependencies {
  return {
    unitOfWork: new PostgresDeliveryUnitOfWork(setup.pool),
    providers: new Map(setup.providers.map((provider) => [
      provider.name,
      provider,
    ])),
    routePlans: new Map(CHANNELS
      .map((channel) => [
        channel,
        setup.providers.filter((provider) => provider.channel === channel).map((provider) => provider.name),
      ] as const)
      .filter(([
        ,
        names,
      ]) => names.length > 0)
      .map(([
        channel,
        names,
      ]) => [
        channel,
        createRoutePlan(
          channel,
          names,
        ),
      ])),
    clock: setup.clock,
    breakers: setup.breakers ?? new InMemoryBreakerStore(NEVER_OPENING),
    onBreakersUnavailable: () => undefined,
    bulkheads: new Bulkheads(setup.concurrencyLimits ?? new Map()),
    bulkheadRetryDelayMs: BULKHEAD_RETRY_DELAY_MS,
    retryPolicy: {
      baseDelayMs: 1000,
      maxDelayMs: 60_000,
      maxAttempts: 5,
    },
    messageTtlSeconds: setup.messageTtlSeconds ?? 86_400,
    random: () => 0,
    failureRetryDelayMs: QUEUE_TIMING.failureRetryDelayMs,
    onDeliveryFailed: () => undefined,
    ...testWebhookFanOut(),
    ids: uuidIdGenerator,
  };
}

/**
 * Starts a worker's drain on `setup`: a new queue consumer that hands each claimed batch to
 * `deliverMessages`, as `src/worker.ts` does, or to `handler` when given, until its controller aborts.
 * A delivery that fails on its own is reported among the incidents as `handler_failed`.
 */
export function startDrain(
  setup: DrainSetup,
  concurrency: number,
  handler?: DeliveryBatchHandler,
): Drain {
  const controller = new AbortController();
  const incidents: QueueIncident[] = [];
  let inFlight = 0;

  const dependencies: DeliveryDependencies = {
    ...deliveryDependencies(setup),
    onDeliveryFailed: (
      delivery,
      error,
    ) => {
      incidents.push({
        kind: 'handler_failed',
        delivery,
        error,
      });
    },
  };

  const deliver: DeliveryBatchHandler = handler ?? (async (deliveries) => deliverMessages(
    dependencies,
    deliveries,
  ));

  const queue = new PostgresMessageQueue(
    setup.pool,
    {
      ...QUEUE_TIMING,
      clock: setup.clock,
      timer: setup.timer,
    },
  );

  return {
    controller,
    incidents,
    inFlight: () => inFlight,
    summary: queue.consume(
      async (deliveries) => {
        inFlight += deliveries.length;

        try {
          return await deliver(deliveries);
        } finally {
          inFlight -= deliveries.length;
        }
      },
      {
        concurrency,
        signal: controller.signal,
        shutdownDeadlineMs: SHUTDOWN_DEADLINE_MS,
        onIncident: (incident) => {
          incidents.push(incident);
        },
      },
    ),
  };
}

/**
 * Resolves once `condition` holds, firing the timer between checks so idle drains poll again; time
 * itself only moves when the test moves the clock.
 */
export async function until(
  timer: ManualTimer,
  condition: () => Promise<boolean>,
): Promise<void> {
  while (!await condition()) {
    timer.fire();
    await nextTurn();
  }
}

/** Whether the outbox of `pool` is empty. */
async function isDrained(pool: pg.Pool): Promise<boolean> {
  const { rows: [row] } = await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM outbox');

  return row?.count === 0;
}

/** Resolves once the outbox of `pool` is empty. */
export async function untilDrained(
  setup: Pick<DrainSetup, 'pool' | 'timer'>,
): Promise<void> {
  await until(
    setup.timer,
    async () => isDrained(setup.pool),
  );
}

/**
 * Resolves once the outbox of `pool` is empty, firing the timer between checks so the waits end, and
 * moving the clock `stepMs` forward whenever none of `drains` has a delivery in flight, so the rows
 * released or retried for later come due.
 *
 * @remarks
 * The clock stands still while a delivery is in flight: on a slow database, a loop that moved it on
 * every check could carry it past the lease of a delivery still writing, and the row would be claimed
 * again under it.
 */
export async function untilDrainedAsTimePasses(
  setup: Pick<DrainSetup, 'pool' | 'clock' | 'timer'>,
  drains: readonly Drain[],
  stepMs: number,
): Promise<void> {
  while (!await isDrained(setup.pool)) {
    if (drains.every((drain) => drain.inFlight() === 0)) {
      setup.clock.advance(stepMs);
    }

    setup.timer.fire();
    await nextTurn();
  }
}

/** Aborts `drain` and gives its summary, ending the shutdown deadline's wait on the way. */
export async function stopDrain(
  drain: Drain,
  timer: ManualTimer,
): Promise<ConsumeSummary> {
  drain.controller.abort();

  let isStopped = false;

  const summary = drain.summary.finally(() => {
    isStopped = true;
  });

  await until(
    timer,
    () => Promise.resolve(isStopped),
  );

  return summary;
}
