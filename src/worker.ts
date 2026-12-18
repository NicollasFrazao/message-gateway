// Composition root of the worker process. It drains the outbox: claims due
// rows under leases, in batches, and delivers each batch's messages through the providers of the
// configuration, each built by its PROVIDER_<NAME>_KIND: simulated, Amazon SES for e-mail, or AWS End
// User Messaging SMS for SMS, whose sends are made idempotent across workers by the provider idempotency store (ADR 0020). Each batch
// gets one transaction before the calls and one after, routed past the providers whose circuit breaker,
// shared with every worker in Redis, is open. At most WORKER_MAX_IN_FLIGHT
// deliveries run at once, and at most PROVIDER_<NAME>_CONCURRENCY of them call
// the same provider; the others wait in the queue. Each simulated provider with a
// callback secret reports what became of its accepted sends by calling back
// the API at CALLBACK_BASE_URL, signed, as a real provider would. It also checks the database
// at startup and on an interval, and runs maintenance (partitions ahead, retention, idempotency key
// expiry, delivered webhook deliveries past 30 days) at startup and every hour, one instance at a time across the fleet.
// A second loop dispatches the webhook deliveries the status events wrote: it claims due rows of
// webhook_deliveries under leases, signs each one, posts it through a sender that checks the address
// it connects to, and settles, retries or releases it (ADR 0019), at most WEBHOOK_MAX_IN_FLIGHT at once.
// On SIGINT or SIGTERM both loops stop claiming, wait for the work in flight
// up to WORKER_SHUTDOWN_DEADLINE_MS, release the rows of what has not
// finished, and only then is the pool closed.
import { Bulkheads } from './application/bulkheads.js';
import type {
  ClaimedDelivery,
  ClaimedWebhookDelivery,
  Provider,
} from './application/ports.js';
import { deliverMessages } from './application/deliver-message.js';
import { dispatchWebhookDeliveries } from './application/dispatch-webhook-deliveries.js';
import type { WebhookSkip } from './application/webhook-fan-out.js';
import { maintenanceWarnings, runMaintenance } from './application/maintenance.js';
import { type Config, loadConfig } from './config.js';
import { uuidIdGenerator } from './infrastructure/crypto-key-generator.js';
import { createPool, pingDatabase } from './infrastructure/database.js';
import { InProcessMetrics } from './infrastructure/in-process-metrics.js';
import { PostgresDatabaseMaintenance } from './infrastructure/postgres-database-maintenance.js';
import { PostgresDeliveryUnitOfWork } from './infrastructure/postgres-delivery-unit-of-work.js';
import { hmacCallbackSignatures } from './infrastructure/hmac-callback-signatures.js';
import { hmacWebhookSignatures } from './infrastructure/hmac-webhook-signatures.js';
import { HttpWebhookSender } from './infrastructure/http-webhook-sender.js';
import { PostgresMessageQueue } from './infrastructure/postgres-message-queue.js';
import { PostgresProviderIdempotencyStore } from './infrastructure/postgres-provider-idempotency-store.js';
import type { ProviderSendKey } from './infrastructure/provider-idempotency-store.js';
import { PostgresWebhookDeliveryQueue } from './infrastructure/postgres-webhook-delivery-queue.js';
import { PostgresWebhookDispatchReader } from './infrastructure/postgres-webhook-repository.js';
import { AwsSmsProvider, createSmsClient } from './infrastructure/providers/aws-sms-provider.js';
import { FetchCallbackSender } from './infrastructure/providers/fetch-callback-sender.js';
import { createSesClient, SesEmailProvider } from './infrastructure/providers/ses-email-provider.js';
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

// Longer than the slowest webhook post may take (WEBHOOK_TIMEOUT_MS, ten seconds by default, plus
// the body), so a lease ends only when its worker is gone.
const WEBHOOK_LEASE_MS = 120_000;

// How long a delivery whose webhook is disabled waits before it is claimed again: often enough that
// enabling the webhook again resumes its deliveries soon, rarely enough that a disabled webhook costs
// a claim a minute per delivery.
const WEBHOOK_DISABLED_RETRY_DELAY_MS = 60_000;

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

// The record of the sends to the real providers, shared by every worker; each of its statements
// commits on its own, outside the delivery transactions.
const providerIdempotencyStore = new PostgresProviderIdempotencyStore(pool);

// The send happened; its claim expires by itself, and a retry may send once more (ADR 0020).
function onProviderStoreError(
  error: unknown,
  key: ProviderSendKey,
): void {
  console.warn(
    'worker provider idempotency store failed after a send',
    {
      key,
      error,
    },
  );
}

/** Builds the provider a configured one's kind names. */
function buildProvider(settings: Config['providers'][number]): Provider {
  switch (settings.kind) {
    case 'simulated': {
      return new SimulatedProvider({
        ...settings,
        clock: systemClock,
        timer: systemTimer,
        callbackSender,
      });
    }

    case 'ses': {
      return new SesEmailProvider({
        name: settings.name,
        fromAddress: settings.fromAddress,
        configurationSet: settings.configurationSet,
        // The default credential chain: the environment, the shared files, or the instance or task role.
        client: createSesClient(settings),
        timeoutMs: settings.timeoutMs,
        store: providerIdempotencyStore,
        clock: systemClock,
        onStoreError: onProviderStoreError,
      });
    }

    case 'aws_sms': {
      return new AwsSmsProvider({
        name: settings.name,
        originationIdentity: settings.originationIdentity,
        messageType: settings.messageType,
        // The default credential chain, as for SES.
        client: createSmsClient(settings),
        timeoutMs: settings.timeoutMs,
        store: providerIdempotencyStore,
        clock: systemClock,
        onStoreError: onProviderStoreError,
      });
    }
  }
}

// The providers, by name, which the route plans refer to.
const providers = new Map(config.providers.map((settings) => [
  settings.name,
  buildProvider(settings),
]));

await pingDatabase(pool);

console.info(
  'worker started',
  {
    providers: Object.fromEntries(config.providers.map((settings) => [
      settings.name,
      settings.kind,
    ])),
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

const metrics = new InProcessMetrics();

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
  metrics,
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

const webhookQueue = new PostgresWebhookDeliveryQueue(
  pool,
  {
    clock: systemClock,
    timer: systemTimer,
    leaseMs: WEBHOOK_LEASE_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
    failureRetryDelayMs: FAILURE_RETRY_DELAY_MS,
  },
);

const webhookDispatch = {
  webhooks: new PostgresWebhookDispatchReader(pool),
  // As the API's guard: only development may post to http://localhost, and only while it resolves to loopback.
  sender: new HttpWebhookSender({
    timeoutMs: config.webhookDispatch.timeoutMs,
    allowLocalhostLoopback: config.nodeEnv === 'development',
    clock: systemClock,
  }),
  signatures: hmacWebhookSignatures,
  clock: systemClock,
  metrics,
  retryPolicy: config.webhookDispatch.retryPolicy,
  random: Math.random,
  disabledRetryDelayMs: WEBHOOK_DISABLED_RETRY_DELAY_MS,
  failureRetryDelayMs: FAILURE_RETRY_DELAY_MS,
  onDeliveryFailed: (
    claimed: ClaimedWebhookDelivery,
    error: unknown,
  ) => {
    console.error(
      'worker webhook delivery failed',
      {
        deliveryId: claimed.id,
        error,
      },
    );
  },
};

const dispatching = new AbortController();

// Each claimed batch is posted at once, and its verdicts, with one attempt row per post, are settled
// in one transaction.
const dispatch = webhookQueue.consume(
  async (claimed) => dispatchWebhookDeliveries(
    webhookDispatch,
    claimed,
  ),
  {
    concurrency: config.webhookDispatch.maxInFlight,
    signal: dispatching.signal,
    shutdownDeadlineMs: config.workerShutdownDeadlineMs,
    onIncident: (incident) => {
      if (incident.kind === 'lost_lease') {
        console.warn(
          'worker lost the lease of a webhook delivery',
          { deliveryId: incident.delivery.id },
        );

        return;
      }

      console.error(
        `worker webhook dispatch incident: ${incident.kind}`,
        incident.error,
      );
    },
  },
).then(
  (summary) => {
    console.info(
      'worker webhook dispatch stopped',
      summary,
    );
  },
  (error: unknown) => {
    console.error(
      'worker webhook dispatch failed',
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
            webhookDeliveriesDeleted: outcome.webhookDeliveries.deleted,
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
  dispatching.abort();
  clearInterval(heartbeat);
  clearInterval(maintenanceTimer);

  await Promise.all([
    drain,
    dispatch,
  ]);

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
