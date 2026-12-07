import { randomUUID } from 'node:crypto';
import { describe, it } from 'vitest';
import { accountRepositoryContract } from '../contract/account-repository.contract.js';
import { apiKeyRepositoryContract } from '../contract/api-key-repository.contract.js';
import { optOutRepositoryContract } from '../contract/opt-out-repository.contract.js';
import { InMemoryAccountRepository, InMemoryApiKeyRepository, InMemoryOptOutRepository } from '../support/in-memory-repositories.js';

describe('AccountRepository in memory', () => {
  it.each(accountRepositoryContract)('$name', async ({ check }) => {
    await check(new InMemoryAccountRepository());
  });
});

describe('ApiKeyRepository in memory', () => {
  it.each(apiKeyRepositoryContract)('$name', async ({ check }) => {
    await check({
      keys: new InMemoryApiKeyRepository(),
      existingAccount: () => Promise.resolve(`acct-${randomUUID()}`),
    });
  });
});

describe('OptOutRepository in memory', () => {
  it.each(optOutRepositoryContract)('$name', async ({ check }) => {
    await check({
      optOuts: new InMemoryOptOutRepository(),
      existingAccount: () => Promise.resolve(`acct-${randomUUID()}`),
    });
  });
});
