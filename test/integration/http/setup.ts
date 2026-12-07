import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { Authenticator } from '../../../src/application/authenticate.js';
import { createAccount, type CreatedAccount } from '../../../src/application/create-account.js';
import { getAccount } from '../../../src/application/get-account.js';
import { buildApp } from '../../../src/http/app.js';
import { cryptoKeyGenerator, uuidIdGenerator } from '../../../src/infrastructure/crypto-key-generator.js';
import { pingDatabase } from '../../../src/infrastructure/database.js';
import { PostgresAccountRepository } from '../../../src/infrastructure/postgres-account-repository.js';
import { PostgresApiKeyRepository } from '../../../src/infrastructure/postgres-api-key-repository.js';
import { systemClock } from '../../../src/infrastructure/system-clock.js';
import { ConformantClient } from './openapi-conformance.js';

/** The app wired as `src/api.ts` wires it, over `pool`, with a conformance-checking client. */
export interface IntegrationApp {
  app: FastifyInstance;
  client: ConformantClient;
  /** Creates an account and its key in the same database, as `npm run account:create` does. */
  newAccount: (name: string) => Promise<CreatedAccount>;
  apiKeys: PostgresApiKeyRepository;
}

/**
 * Builds the app over `pool` the way the composition root does.
 *
 * @param pool - The database the repositories and the readiness probe use.
 * @param cacheTtlMs - How long the authenticator reuses a lookup.
 */
export async function integrationApp(
  pool: pg.Pool,
  cacheTtlMs = 30_000,
): Promise<IntegrationApp> {
  const accounts = new PostgresAccountRepository(pool);
  const apiKeys = new PostgresApiKeyRepository(pool);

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
    probes: { database: () => pingDatabase(pool) },
    requestIds: uuidIdGenerator,
  });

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
