import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { Authenticator } from '../../../src/application/authenticate.js';
import { createAccount, type CreatedAccount } from '../../../src/application/create-account.js';
import { getAccount } from '../../../src/application/get-account.js';
import { messageBatchUseCases } from '../../../src/application/message-batches.js';
import { messageUseCases } from '../../../src/application/messages.js';
import { optOutUseCases } from '../../../src/application/opt-outs.js';
import { providerCallbackUseCases } from '../../../src/application/provider-callbacks.js';
import type { Clock, Metrics, QueueStats, RateLimiter, WebhookDestinationGuard } from '../../../src/application/ports.js';
import { webhookDeliveryUseCases } from '../../../src/application/webhook-deliveries.js';
import { webhookUseCases } from '../../../src/application/webhooks.js';
import type { RateLimit } from '../../../src/domain/account.js';
import { buildApp, type AppDependencies } from '../../../src/http/app.js';
import { cryptoKeyGenerator, uuidIdGenerator } from '../../../src/infrastructure/crypto-key-generator.js';
import { pingDatabase } from '../../../src/infrastructure/database.js';
import { hmacCallbackSignatures } from '../../../src/infrastructure/hmac-callback-signatures.js';
import { PostgresAccountRepository } from '../../../src/infrastructure/postgres-account-repository.js';
import { PostgresApiKeyRepository } from '../../../src/infrastructure/postgres-api-key-repository.js';
import { PostgresDeliveryUnitOfWork } from '../../../src/infrastructure/postgres-delivery-unit-of-work.js';
import { PostgresMessageBatchRepository } from '../../../src/infrastructure/postgres-message-batch-repository.js';
import { PostgresMessageRepository } from '../../../src/infrastructure/postgres-message-repository.js';
import { PostgresOptOutRepository } from '../../../src/infrastructure/postgres-opt-out-repository.js';
import { PostgresQueueStats } from '../../../src/infrastructure/postgres-queue-stats.js';
import { PostgresSubmissionUnitOfWork } from '../../../src/infrastructure/postgres-submission-unit-of-work.js';
import { PostgresWebhookDeliveryRepository } from '../../../src/infrastructure/postgres-webhook-delivery-repository.js';
import { PostgresWebhookRepository } from '../../../src/infrastructure/postgres-webhook-repository.js';
import { pingRedis } from '../../../src/infrastructure/redis.js';
import { RedisRateLimiter } from '../../../src/infrastructure/redis-rate-limiter.js';
import { systemClock } from '../../../src/infrastructure/system-clock.js';
import { fakeDestinationGuard, testWebhookFanOut } from '../../support/fakes.js';
import { testRedis } from '../helpers.js';
import { ConformantClient } from './openapi-conformance.js';

/** The callback secret of {@link SIGNED_PROVIDER}. */
export const CALLBACK_SECRET = 'integration-callback-secret-of-32-chars';

/** A provider configured with {@link CALLBACK_SECRET}. */
export const SIGNED_PROVIDER = 'sms_primary';

/** How far a callback's timestamp may be from now, in seconds. */
export const CALLBACK_TOLERANCE_SECONDS = 300;

/** The app wired as `src/api.ts` wires it, over `pool`, with a conformance-checking client. */
export interface IntegrationApp {
  app: FastifyInstance;
  client: ConformantClient;
  /**
   * Creates an account and its key in the same database, as `npm run account:create` does, with the
   * default rate limit unless the test names one.
   */
  newAccount: (
    name: string,
    rateLimit?: RateLimit,
  ) => Promise<CreatedAccount>;
  apiKeys: PostgresApiKeyRepository;
}

/** What an integration test may replace in the app. */
interface IntegrationAppOptions {
  /** How long the authenticator reuses a lookup. */
  cacheTtlMs?: number;
  /** The clock opt-outs and messages are created at; the system clock when left out. */
  clock?: Clock;
  /**
   * The Redis the readiness probe pings, left open when the app closes; a new client on the test
   * database, quit with the app, when left out.
   */
  redis?: Redis;
  /** The token buckets; in the Redis of `redis` when left out. */
  limiter?: RateLimiter;
  /** The bucket of each client IP; one no test exhausts when left out, as every test shares 127.0.0.1. */
  ipPolicy?: RateLimit;
  /** Whether the app refuses requests while the limiter is unavailable. */
  failClosed?: boolean;
  /** Where the unavailability of the limiter is counted; nowhere when left out. */
  metrics?: Metrics;
  /** Fastify's logger setting, so a test can read what the app logs. */
  logger?: AppDependencies['logger'];
  /** How far behind the outbox is; read from `pool` when left out. */
  queueStats?: QueueStats;
  /**
   * How old the oldest due outbox row may get before submissions are refused; one no test data
   * reaches when left out.
   */
  maxQueueLagSeconds?: number;
  /** Tells whether a webhook URL may be called; one that allows every host, without resolving it, when left out. */
  guard?: WebhookDestinationGuard;
  /** Whether a webhook may be registered at `http://localhost`, as in development; refused when left out. */
  allowLocalhost?: boolean;
}

/**
 * The lag threshold of an app whose test does not name one: about ten years. Nothing drains the
 * outbox, and the contracts write rows due on fixed dates in the past, so every row stays due.
 */
const GENEROUS_MAX_QUEUE_LAG_SECONDS = 315_360_000;

/** The IP policy of an app whose test does not name one: every test file injects from 127.0.0.1. */
const GENEROUS_IP_POLICY: RateLimit = {
  perSecond: 100_000,
  burst: 100_000,
};

/**
 * Builds the app over `pool` the way the composition root does.
 *
 * @param pool - The database the repositories and the readiness probe use.
 * @param options - What the test replaces.
 */
export async function integrationApp(
  pool: pg.Pool,
  options: IntegrationAppOptions = {},
): Promise<IntegrationApp> {
  const accounts = new PostgresAccountRepository(pool);
  const apiKeys = new PostgresApiKeyRepository(pool);
  const optOuts = new PostgresOptOutRepository(pool);
  const cacheTtlMs = options.cacheTtlMs ?? 30_000;
  const unitOfWork = new PostgresSubmissionUnitOfWork(pool);
  const webhooks = new PostgresWebhookRepository(pool);
  const redis = options.redis ?? testRedis();

  const webhookFanOut = {
    ...testWebhookFanOut(),
    ids: uuidIdGenerator,
  };

  const app = buildApp({
    authenticator: new Authenticator({
      apiKeys,
      keys: cryptoKeyGenerator,
      clock: systemClock,
      cacheTtlMs,
    }),
    rateLimits: {
      limiter: options.limiter ?? new RedisRateLimiter(redis),
      metrics: options.metrics ?? { increment: () => undefined },
      ipPolicy: options.ipPolicy ?? GENEROUS_IP_POLICY,
      failClosed: options.failClosed ?? false,
    },
    backpressure: {
      queueStats: options.queueStats ?? new PostgresQueueStats(
        pool,
        systemClock,
      ),
      maxQueueLagSeconds: options.maxQueueLagSeconds ?? GENEROUS_MAX_QUEUE_LAG_SECONDS,
    },
    getAccount: (accountId) => getAccount(
      accounts,
      accountId,
    ),
    optOuts: optOutUseCases({
      optOuts,
      clock: options.clock ?? systemClock,
      ids: uuidIdGenerator,
    }),
    messages: messageUseCases({
      unitOfWork,
      messages: new PostgresMessageRepository(pool),
      clock: options.clock ?? systemClock,
      ...webhookFanOut,
      ids: uuidIdGenerator,
      webhooks,
    }),
    messageTtlSeconds: 86_400,
    batches: messageBatchUseCases({
      unitOfWork,
      batches: new PostgresMessageBatchRepository(pool),
      clock: options.clock ?? systemClock,
      ...webhookFanOut,
      ids: uuidIdGenerator,
      webhooks,
    }),
    providerCallbacks: providerCallbackUseCases({
      unitOfWork: new PostgresDeliveryUnitOfWork(pool),
      signatures: hmacCallbackSignatures,
      clock: options.clock ?? systemClock,
      callbackSecrets: new Map([
        [
          SIGNED_PROVIDER,
          CALLBACK_SECRET,
        ],
        [
          'sms_backup',
          null,
        ],
      ]),
      timestampToleranceSeconds: CALLBACK_TOLERANCE_SECONDS,
      ...webhookFanOut,
    }),
    webhooks: webhookUseCases({
      webhooks,
      guard: options.guard ?? fakeDestinationGuard(),
      clock: options.clock ?? systemClock,
      ids: uuidIdGenerator,
      keys: cryptoKeyGenerator,
      urlRules: { allowLocalhost: options.allowLocalhost ?? false },
    }),
    webhookDeliveries: webhookDeliveryUseCases({
      webhooks,
      deliveries: new PostgresWebhookDeliveryRepository(pool),
      clock: options.clock ?? systemClock,
    }),
    digest: (text) => cryptoKeyGenerator.sha256(text),
    probes: {
      database: () => pingDatabase(pool),
      redis: () => pingRedis(redis),
    },
    requestIds: uuidIdGenerator,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  });

  if (options.redis === undefined) {
    app.addHook(
      'onClose',
      async () => {
        await redis.quit();
      },
    );
  }

  return {
    app,
    client: await ConformantClient.over(app),
    apiKeys,
    newAccount: (
      name,
      rateLimit,
    ) => createAccount(
      {
        accounts,
        apiKeys,
        clock: systemClock,
        ids: uuidIdGenerator,
        keys: cryptoKeyGenerator,
      },
      {
        name,
        ...(rateLimit === undefined ? {} : { rateLimit }),
      },
    ),
  };
}
