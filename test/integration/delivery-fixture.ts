import type pg from 'pg';
import { deliverMessage, type DeliveryDependencies } from '../../src/application/deliver-message.js';
import type { BreakerStore, ConsumeSummary, DeliveryHandler, QueueIncident } from '../../src/application/ports.js';
import { createRoutePlan } from '../../src/domain/routing.js';
import { PostgresDeliveryUnitOfWork } from '../../src/infrastructure/postgres-delivery-unit-of-work.js';
import { PostgresMessageQueue } from '../../src/infrastructure/postgres-message-queue.js';
import { QUEUE_TIMING } from '../contract/message-queue.contract.js';
import type { FakeClock, ManualTimer } from '../support/fakes.js';
import { InMemoryBreakerStore } from '../support/in-memory-breaker-store.js';
import { nextTurn } from '../support/fakes.js';
import type { ScriptedProvider } from '../support/scripted-provider.js';

/** The shutdown deadline every drain of these tests stops with. */
const SHUTDOWN_DEADLINE_MS = 10_000;

/** What the drains of one test share: the database, the time, and the SMS providers. */
export interface DrainSetup {
  readonly pool: pg.Pool;
  readonly clock: FakeClock;
  readonly timer: ManualTimer;
  /** The SMS providers, in the order the route plan tries them. */
  readonly providers: readonly ScriptedProvider[];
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
}

/** The dependencies of {@link deliverMessage} over `setup`, with no jitter: every retry is due at once. */
export function deliveryDependencies(setup: DrainSetup): DeliveryDependencies {
  return {
    unitOfWork: new PostgresDeliveryUnitOfWork(setup.pool),
    providers: new Map(setup.providers.map((provider) => [
      provider.name,
      provider,
    ])),
    routePlans: new Map([
      [
        'sms',
        createRoutePlan(
          'sms',
          setup.providers.map((provider) => provider.name),
        ),
      ],
    ]),
    clock: setup.clock,
    breakers: setup.breakers ?? new InMemoryBreakerStore(NEVER_OPENING),
    onBreakersUnavailable: () => undefined,
    retryPolicy: {
      baseDelayMs: 1000,
      maxDelayMs: 60_000,
      maxAttempts: 5,
    },
    messageTtlSeconds: setup.messageTtlSeconds ?? 86_400,
    random: () => 0,
  };
}

/**
 * Starts a worker's drain on `setup`: a new queue consumer that hands each claim to `deliverMessage`,
 * or to `handler` when given, until its controller aborts.
 */
export function startDrain(
  setup: DrainSetup,
  concurrency: number,
  handler?: DeliveryHandler,
): Drain {
  const controller = new AbortController();
  const incidents: QueueIncident[] = [];
  const dependencies = deliveryDependencies(setup);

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
    summary: queue.consume(
      handler ?? (async (delivery) => deliverMessage(
        dependencies,
        delivery,
      )),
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

/** Resolves once the outbox of `pool` is empty. */
export async function untilDrained(
  setup: Pick<DrainSetup, 'pool' | 'timer'>,
): Promise<void> {
  await until(
    setup.timer,
    async () => {
      const { rows: [row] } = await setup.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM outbox');

      return row?.count === 0;
    },
  );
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
