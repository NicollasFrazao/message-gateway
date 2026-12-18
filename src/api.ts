// Composition root of the API process: reads the configuration, opens the
// pool and the Redis client, wires the repositories, the authenticator, the rate limits, the
// backpressure, the provider callbacks, the webhooks and the probes into the HTTP app, and listens. The HTTP layer reaches the infrastructure only
// through what this file hands it.
import { Authenticator } from './application/authenticate.js';
import { getAccount } from './application/get-account.js';
import { messageBatchUseCases } from './application/message-batches.js';
import { messageUseCases } from './application/messages.js';
import { optOutUseCases } from './application/opt-outs.js';
import { providerCallbackUseCases } from './application/provider-callbacks.js';
import type { WebhookSkip } from './application/webhook-fan-out.js';
import { webhookUseCases } from './application/webhooks.js';
import { loadConfig } from './config.js';
import { buildApp } from './http/app.js';
import { cryptoKeyGenerator, uuidIdGenerator } from './infrastructure/crypto-key-generator.js';
import { createPool, pingDatabase } from './infrastructure/database.js';
import { DnsWebhookDestinationGuard } from './infrastructure/dns-webhook-destination-guard.js';
import { hmacCallbackSignatures } from './infrastructure/hmac-callback-signatures.js';
import { PostgresAccountRepository } from './infrastructure/postgres-account-repository.js';
import { PostgresApiKeyRepository } from './infrastructure/postgres-api-key-repository.js';
import { PostgresDeliveryUnitOfWork } from './infrastructure/postgres-delivery-unit-of-work.js';
import { PostgresMessageBatchRepository } from './infrastructure/postgres-message-batch-repository.js';
import { PostgresMessageRepository } from './infrastructure/postgres-message-repository.js';
import { PostgresOptOutRepository } from './infrastructure/postgres-opt-out-repository.js';
import { PostgresQueueStats } from './infrastructure/postgres-queue-stats.js';
import { InProcessMetrics } from './infrastructure/in-process-metrics.js';
import { PostgresSubmissionUnitOfWork } from './infrastructure/postgres-submission-unit-of-work.js';
import { PostgresWebhookDeliveryRepository } from './infrastructure/postgres-webhook-delivery-repository.js';
import { PostgresWebhookRepository } from './infrastructure/postgres-webhook-repository.js';
import { createRedis, pingRedis } from './infrastructure/redis.js';
import { RedisRateLimiter } from './infrastructure/redis-rate-limiter.js';
import { systemClock } from './infrastructure/system-clock.js';

const MS_PER_SECOND = 1000;

const config = loadConfig();

const pool = createPool(
  config.databaseUrl,
  config.apiDatabasePoolSize,
);

const redis = createRedis(config.redis);
const accounts = new PostgresAccountRepository(pool);
const optOuts = new PostgresOptOutRepository(pool);
const unitOfWork = new PostgresSubmissionUnitOfWork(pool);
const webhooks = new PostgresWebhookRepository(pool);

// TODO(#140): the routes of a webhook's deliveries read and requeue through it.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- built ahead of the routes of #140, its only reader.
const webhookDeliveries = new PostgresWebhookDeliveryRepository(pool);
const metrics = new InProcessMetrics();

// What the status events of the API's transactions need to write the deliveries they owe their
// webhooks. A skipped webhook is expected after a disable or a delete, so it is only logged at debug.
const webhookFanOut = {
  ids: uuidIdGenerator,
  metrics,
  onWebhookSkipped: (skip: WebhookSkip) => {
    console.debug(
      'api webhook skipped',
      skip,
    );
  },
};

// Only development may register a webhook at http://localhost, which the guard then lets through.
const allowLocalhost = config.nodeEnv === 'development';

const authenticator = new Authenticator({
  apiKeys: new PostgresApiKeyRepository(pool),
  keys: cryptoKeyGenerator,
  clock: systemClock,
  cacheTtlMs: config.apiKeyCacheTtlSeconds * MS_PER_SECOND,
});

const app = buildApp({
  authenticator,
  rateLimits: {
    limiter: new RedisRateLimiter(redis),
    metrics,
    ipPolicy: config.ipRateLimit,
    failClosed: config.rateLimitFailClosed,
  },
  backpressure: {
    queueStats: new PostgresQueueStats(
      pool,
      systemClock,
    ),
    maxQueueLagSeconds: config.maxQueueLagSeconds,
  },
  trustProxy: config.trustProxy,
  getAccount: (accountId) => getAccount(
    accounts,
    accountId,
  ),
  optOuts: optOutUseCases({
    optOuts,
    clock: systemClock,
    ids: uuidIdGenerator,
  }),
  messages: messageUseCases({
    ...webhookFanOut,
    unitOfWork,
    messages: new PostgresMessageRepository(pool),
    clock: systemClock,
    ids: uuidIdGenerator,
    webhooks,
  }),
  messageTtlSeconds: config.messageTtlSeconds,
  batches: messageBatchUseCases({
    ...webhookFanOut,
    unitOfWork,
    batches: new PostgresMessageBatchRepository(pool),
    clock: systemClock,
    ids: uuidIdGenerator,
    webhooks,
  }),
  providerCallbacks: providerCallbackUseCases({
    ...webhookFanOut,
    unitOfWork: new PostgresDeliveryUnitOfWork(pool),
    signatures: hmacCallbackSignatures,
    clock: systemClock,
    callbackSecrets: new Map(config.providers.map((provider) => [
      provider.name,
      provider.callbackSecret,
    ])),
    timestampToleranceSeconds: config.callbackTimestampToleranceSeconds,
  }),
  webhooks: webhookUseCases({
    webhooks,
    guard: new DnsWebhookDestinationGuard({ allowLocalhostLoopback: allowLocalhost }),
    clock: systemClock,
    ids: uuidIdGenerator,
    keys: cryptoKeyGenerator,
    urlRules: { allowLocalhost },
  }),
  digest: (text) => cryptoKeyGenerator.sha256(text),
  probes: {
    database: () => pingDatabase(pool),
    redis: () => pingRedis(redis),
  },
  requestIds: uuidIdGenerator,
  logger: { level: config.logLevel },
});

async function shutdown(): Promise<void> {
  await app.close();
  await pool.end();
  await redis.quit();
}

process.once(
  'SIGINT',
  () => void shutdown(),
);

process.once(
  'SIGTERM',
  () => void shutdown(),
);

await app.listen({
  port: config.port,
  host: '0.0.0.0',
});
