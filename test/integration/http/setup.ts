import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { Authenticator } from '../../../src/application/authenticate.js';
import { createAccount, type CreatedAccount } from '../../../src/application/create-account.js';
import { getAccount } from '../../../src/application/get-account.js';
import { messageBatchUseCases } from '../../../src/application/message-batches.js';
import { messageUseCases } from '../../../src/application/messages.js';
import { optOutUseCases } from '../../../src/application/opt-outs.js';
import type { Clock } from '../../../src/application/ports.js';
import { buildApp } from '../../../src/http/app.js';
import { cryptoKeyGenerator, uuidIdGenerator } from '../../../src/infrastructure/crypto-key-generator.js';
import { pingDatabase } from '../../../src/infrastructure/database.js';
import { PostgresAccountRepository } from '../../../src/infrastructure/postgres-account-repository.js';
import { PostgresApiKeyRepository } from '../../../src/infrastructure/postgres-api-key-repository.js';
import { PostgresMessageBatchRepository } from '../../../src/infrastructure/postgres-message-batch-repository.js';
import { PostgresMessageRepository } from '../../../src/infrastructure/postgres-message-repository.js';
import { PostgresOptOutRepository } from '../../../src/infrastructure/postgres-opt-out-repository.js';
import { PostgresSubmissionUnitOfWork } from '../../../src/infrastructure/postgres-submission-unit-of-work.js';
import { pingRedis } from '../../../src/infrastructure/redis.js';
import { systemClock } from '../../../src/infrastructure/system-clock.js';
import { testRedis } from '../helpers.js';
import { ConformantClient } from './openapi-conformance.js';

/** The app wired as `src/api.ts` wires it, over `pool`, with a conformance-checking client. */
export interface IntegrationApp {
  app: FastifyInstance;
  client: ConformantClient;
  /** Creates an account and its key in the same database, as `npm run account:create` does. */
  newAccount: (name: string) => Promise<CreatedAccount>;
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
}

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
  const redis = options.redis ?? testRedis();

  const app = buildApp({
    authenticator: new Authenticator({
      apiKeys,
      keys: cryptoKeyGenerator,
      clock: systemClock,
      cacheTtlMs,
    }),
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
      ids: uuidIdGenerator,
    }),
    batches: messageBatchUseCases({
      unitOfWork,
      batches: new PostgresMessageBatchRepository(pool),
      clock: options.clock ?? systemClock,
      ids: uuidIdGenerator,
    }),
    digest: (text) => cryptoKeyGenerator.sha256(text),
    probes: {
      database: () => pingDatabase(pool),
      redis: () => pingRedis(redis),
    },
    requestIds: uuidIdGenerator,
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
    newAccount: (name) => createAccount(
      {
        accounts,
        apiKeys,
        clock: systemClock,
        ids: uuidIdGenerator,
        keys: cryptoKeyGenerator,
      },
      { name },
    ),
  };
}
