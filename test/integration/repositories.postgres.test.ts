import { randomUUID } from 'node:crypto';
import { afterAll, describe, it } from 'vitest';
import { PostgresAccountRepository } from '../../src/infrastructure/postgres-account-repository.js';
import { PostgresApiKeyRepository } from '../../src/infrastructure/postgres-api-key-repository.js';
import { PostgresOptOutRepository } from '../../src/infrastructure/postgres-opt-out-repository.js';
import { accountRepositoryContract } from '../contract/account-repository.contract.js';
import { apiKeyRepositoryContract } from '../contract/api-key-repository.contract.js';
import { optOutRepositoryContract } from '../contract/opt-out-repository.contract.js';
import { testPool } from './helpers.js';

const pool = testPool();

afterAll(async () => {
  await pool.end();
});

/** A row in `accounts` for keys and opt-outs to belong to, inserted with raw SQL so the test depends on no adapter. */
async function existingAccount(): Promise<string> {
  const id = `acct-${randomUUID()}`;

  await pool.query(
    "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Keys', 1, 1)",
    [id],
  );

  return id;
}

describe('AccountRepository in PostgreSQL', () => {
  it.each(accountRepositoryContract)('$name', async ({ check }) => {
    await check(new PostgresAccountRepository(pool));
  });
});

describe('ApiKeyRepository in PostgreSQL', () => {
  it.each(apiKeyRepositoryContract)('$name', async ({ check }) => {
    await check({
      keys: new PostgresApiKeyRepository(pool),
      existingAccount,
    });
  });
});

describe('OptOutRepository in PostgreSQL', () => {
  it.each(optOutRepositoryContract)('$name', async ({ check }) => {
    await check({
      optOuts: new PostgresOptOutRepository(pool),
      existingAccount,
    });
  });
});
