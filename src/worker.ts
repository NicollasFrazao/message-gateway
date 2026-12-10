// Composition root of the worker process. It drains the outbox: claims due
// rows under leases, in batches, and delivers each batch's messages through the simulated providers
// of the configuration, with one transaction before the calls and one after, routed past the providers whose circuit breaker,
// shared with every worker in Redis, is open. At most WORKER_MAX_IN_FLIGHT
// deliveries run at once, and at most PROVIDER_<NAME>_CONCURRENCY of them call
// the same provider; the others wait in the queue. Each provider with a
// callback secret reports what became of its accepted sends by calling back
// the API at CALLBACK_BASE_URL, signed, as a real provider would. It also checks the database
// at startup and on an interval, and runs maintenance (partitions ahead, retention, idempotency key
// expiry) at startup and every hour, one instance at a time across the fleet.
// On SIGINT or SIGTERM it stops claiming, waits for the deliveries in flight
// up to WORKER_SHUTDOWN_DEADLINE_MS, releases the rows of those that have not
// finished, and only then closes the pool.
import { Bulkheads } from './application/bulkheads.js';
import type { ClaimedDelivery } from './application/ports.js';
import { deliverMessages } from './application/deliver-message.js';
import type { WebhookSkip } from './application/webhook-fan-out.js';
import { maintenanceWarnings, runMaintenance } from './application/maintenance.js';
import { loadConfig } from './config.js';
import { uuidIdGenerator } from './infrastructure/crypto-key-generator.js';
import { createPool, pingDatabase } from './infrastructure/database.js';
import { InProcessMetrics } from './infrastructure/in-process-metrics.js';
import { PostgresDatabaseMaintenance } from './infrastructure/postgres-database-maintenance.js';
import { PostgresDeliveryUnitOfWork } from './infrastructure/postgres-delivery-unit-of-work.js';
import { hmacCallbackSignatures } from './infrastructure/hmac-callback-signatures.js';
import { PostgresMessageQueue } from './infrastructure/postgres-message-queue.js';
import { FetchCallbackSender } from './infrastructure/providers/fetch-callback-sender.js';
import { SimulatedProvider } from './infrastructure/providers/simulated-provider.js';
import { createRedis } from './infrastructure/redis.js';
import { RedisBreakerStore } from './infrastructure/redis-breaker-store.js';
import { systemClock } from './infrastructure/system-clock.js';
import { systemTimer } from './infrastructure/system-timer.js';

const HEARTBEAT_INTERVAL_MS = 30_000;

// Hourly: the work is idempotent and cheap when there is nothing to do, and
// an instance that skips because another holds the lock tries again soon.
const MAINTENANCE_INTERVAL_MS = 3_600_000;

// Far longer than a send takes (the simulated latency is tens of
// milliseconds), so a lease ends only when its worker is gone.
const LEASE_MS = 60_000;

// How long an idle drain waits before looking for due rows again.
const POLL_INTERVAL_MS = 500;

// How long after a delivery threw (the database or a provider unreachable),
// or its whole batch failed, its row is due again.
const FAILURE_RETRY_DELAY_MS = 5000;

// How long a message whose provider is at its bulkhead limit waits before it is
// claimed again: a few calls' worth, so it is back soon after a slot frees, and
// longer than a claim takes, so a full provider does not keep the drain claiming
// the same rows.
const BULKHEAD_RETRY_DELAY_MS = 200;

const config = loadConfig();

const pool = createPool(
  config.databaseUrl,
  config.workerDatabasePoolSize,
);

const maintenance = new PostgresDatabaseMaintenance(pool);

const redis = createRedis(config.redis);

// No retry: a lost callback leaves its message sent, as a real provider's would.
const callbackSender = new FetchCallbackSender({
  baseUrl: config.callbackBaseUrl,
  signatures: hmacCallbackSignatures,
  clock: systemClock,
  onError: (error) => {
    console.warn(
      'worker provider callback failed',
      error,
    );
  },
});

// The simulated providers, by name, which the route plans refer to.
const providers = new Map(config.providers.map((settings) => [
  settings.name,
  new SimulatedProvider({
    ...settings,
    clock: systemClock,
    timer: systemTimer,
    callbackSender,
  }),
]));

await pingDatabase(pool);

console.info(
  'worker started',
  {
    providers: [...providers.keys()],
    routes: Object.fromEntries(config.routePlans.map((plan) => [
      plan.channel,
      plan.providers,
    ])),
  },
);

const queue = new PostgresMessageQueue(
  pool,
  {
    clock: systemClock,
    timer: systemTimer,
    leaseMs: LEASE_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
    failureRetryDelayMs: FAILURE_RETRY_DELAY_MS,
  },
);

const delivery = {
  unitOfWork: new PostgresDeliveryUnitOfWork(pool),
  providers,
  routePlans: new Map(config.routePlans.map((plan) => [
    plan.channel,
    plan,
  ])),
  clock: systemClock,
  breakers: new RedisBreakerStore(
    redis,
    config.circuitBreaker,
  ),
  // ADR 0013: while Redis does not answer, every breaker counts as closed.
  onBreakersUnavailable: (error: Error) => {
    console.warn(
      'worker circuit breakers unavailable, treating every provider as closed',
      error,
    );
  },
  // ADR 0008: each provider's calls in flight in this worker, bounded by its PROVIDER_<NAME>_CONCURRENCY.
  bulkheads: new Bulkheads(new Map(config.providers.map((settings) => [
    settings.name,
    settings.concurrency,
  ]))),
  bulkheadRetryDelayMs: BULKHEAD_RETRY_DELAY_MS,
  retryPolicy: config.retryPolicy,
  messageTtlSeconds: config.messageTtlSeconds,
  random: Math.random,
  failureRetryDelayMs: FAILURE_RETRY_DELAY_MS,
  onDeliveryFailed: (
    claimed: ClaimedDelivery,
    error: unknown,
  ) => {
    console.error(
      'worker delivery failed',
      {
        messageId: claimed.messageId,
        error,
      },
    );
  },
  ids: uuidIdGenerator,
  metrics: new InProcessMetrics(),
  // A webhook skipped after a disable or a delete is expected, so it is only logged at debug.
  onWebhookSkipped: (skip: WebhookSkip) => {
    console.debug(
      'worker webhook skipped',
      skip,
    );
  },
};

const draining = new AbortController();

// Each claimed batch is delivered together: one transaction prepares every message, the provider
// calls run at once, and one transaction records their answers (ADR 0015). A delivery that fails on
// its own is retried alone.
const drain = queue.consume(
  async (claimed) => deliverMessages(
    delivery,
    claimed,
  ),
  {
    concurrency: config.workerMaxInFlight,
    signal: draining.signal,
    shutdownDeadlineMs: config.workerShutdownDeadlineMs,
    onIncident: (incident) => {
      if (incident.kind === 'lost_lease') {
        console.warn(
          'worker lost the lease of a delivery',
          { messageId: incident.delivery.messageId },
        );

        return;
      }

      console.error(
        `worker delivery incident: ${incident.kind}`,
        incident.error,
      );
    },
  },
).then(
  (summary) => {
    console.info(
      'worker drain stopped',
      summary,
    );
  },
  (error: unknown) => {
    console.error(
      'worker drain failed',
      error,
    );
  },
);

const heartbeat = setInterval(
  () => {
    pingDatabase(pool).catch((error: unknown) => {
      console.error(
        'worker database heartbeat failed',
        error,
      );
    });
  },
  HEARTBEAT_INTERVAL_MS,
);

// The run in flight, if any: a tick while one runs is skipped, and shutdown
// waits for it before closing the pool.
let maintenanceRun: Promise<void> | undefined;

function startMaintenance(): void {
  maintenanceRun ??= runMaintenance({
    maintenance,
    clock: systemClock,
    retentionMonths: config.messageRetentionMonths,
  }).then(
    (outcome) => {
      if (outcome.status === 'busy') {
        console.info('worker maintenance skipped: another instance is running it');
      } else {
        console.info(
          'worker maintenance done',
          {
            dropped: outcome.retention.length - outcome.kept.length,
            idempotencyKeysExpired: outcome.idempotencyKeys.deleted,
          },
        );
      }

      for (const warning of maintenanceWarnings(outcome)) {
        console.warn(`worker maintenance: ${warning}`);
      }
    },
    (error: unknown) => {
      console.error(
        'worker maintenance failed',
        error,
      );
    },
  ).finally(() => {
    maintenanceRun = undefined;
  });
}

startMaintenance();

const maintenanceTimer = setInterval(
  startMaintenance,
  MAINTENANCE_INTERVAL_MS,
);

async function shutdown(): Promise<void> {
  draining.abort();
  clearInterval(heartbeat);
  clearInterval(maintenanceTimer);
  await drain;
  await maintenanceRun;
  await pool.end();
  await redis.quit();
  console.info('worker stopped');
}

process.once(
  'SIGINT',
  () => void shutdown(),
);

process.once(
  'SIGTERM',
  () => void shutdown(),
);
