import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createAccount } from '../../../src/application/create-account.js';
import { InvalidAccountError } from '../../../src/domain/errors.js';
import { FakeClock, predictableKeys, sequentialIds } from '../../support/fakes.js';
import { InMemoryAccountRepository, InMemoryApiKeyRepository } from '../../support/in-memory-repositories.js';

function setup() {
  const accounts = new InMemoryAccountRepository();
  const apiKeys = new InMemoryApiKeyRepository();
  const clock = new FakeClock();

  return {
    accounts,
    apiKeys,
    clock,
    dependencies: {
      accounts,
      apiKeys,
      clock,
      ids: sequentialIds(),
      keys: predictableKeys(),
    },
  };
}

describe('createAccount', () => {
  it('stores the account with the default rate limit and returns its key once', async () => {
    const {
      accounts,
      dependencies,
    } = setup();

    const created = await createAccount(
      dependencies,
      { name: ' Acme ' },
    );

    expect(created.account).toMatchObject({
      id: 'id-1',
      name: 'Acme',
      rateLimit: {
        perSecond: 10,
        burst: 20,
      },
    });

    expect(created.apiKeyId).toBe('id-2');
    expect(created.apiKey).toMatch(/^mgw_[A-Za-z0-9_-]{43}$/);
    expect(await accounts.findById('id-1')).toEqual(created.account);
  });

  it('stores only the SHA-256 of the key and its first 12 characters', async () => {
    const {
      apiKeys,
      clock,
      dependencies,
    } = setup();

    const created = await createAccount(
      dependencies,
      { name: 'Acme' },
    );

    expect(apiKeys.keys).toHaveLength(1);

    expect(apiKeys.keys[0]?.record).toEqual({
      id: 'id-2',
      accountId: 'id-1',
      keyHash: Uint8Array.from(createHash('sha256').update(created.apiKey).digest()),
      keyPrefix: created.apiKey.slice(
        0,
        12,
      ),
      createdAt: clock.now(),
    });

    expect(JSON.stringify(apiKeys.keys)).not.toContain(created.apiKey);
  });

  it('takes the rate limit it is given', async () => {
    const { dependencies } = setup();

    const created = await createAccount(
      dependencies,
      {
        name: 'Acme',
        rateLimit: {
          perSecond: 2,
          burst: 3,
        },
      },
    );

    expect(created.account.rateLimit).toEqual({
      perSecond: 2,
      burst: 3,
    });
  });

  it('stores nothing when the name is invalid', async () => {
    const {
      accounts,
      apiKeys,
      dependencies,
    } = setup();

    await expect(createAccount(
      dependencies,
      { name: '  ' },
    )).rejects.toThrow(InvalidAccountError);

    expect(accounts.accounts.size).toBe(0);
    expect(apiKeys.keys).toHaveLength(0);
  });
});
