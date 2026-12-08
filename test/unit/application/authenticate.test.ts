import { describe, expect, it } from 'vitest';
import { Authenticator } from '../../../src/application/authenticate.js';
import { createAccount } from '../../../src/application/create-account.js';
import { ApplicationError } from '../../../src/application/errors.js';
import { DEFAULT_RATE_LIMIT } from '../../../src/domain/account.js';
import { getAccount } from '../../../src/application/get-account.js';
import { FakeClock, predictableKeys, sequentialIds, UNKNOWN_API_KEY } from '../../support/fakes.js';
import { InMemoryAccountRepository, InMemoryApiKeyRepository } from '../../support/in-memory-repositories.js';

async function setup(cacheTtlMs = 30_000) {
  const accounts = new InMemoryAccountRepository();
  const apiKeys = new InMemoryApiKeyRepository(accounts);
  const clock = new FakeClock();
  const keys = predictableKeys();

  const created = await createAccount(
    {
      accounts,
      apiKeys,
      clock,
      ids: sequentialIds(),
      keys,
    },
    { name: 'Acme' },
  );

  const authenticator = new Authenticator({
    apiKeys,
    keys,
    clock,
    cacheTtlMs,
  });

  return {
    accounts,
    apiKeys,
    clock,
    created,
    authenticator,
  };
}

describe('Authenticator', () => {
  it('gives the account a key belongs to', async () => {
    const {
      authenticator,
      created,
    } = await setup();

    expect(await authenticator.authenticate(created.apiKey)).toEqual({
      accountId: created.account.id,
      rateLimit: DEFAULT_RATE_LIMIT,
    });
  });

  it('gives the rate limit of the account, from the cache too', async () => {
    const {
      accounts,
      apiKeys,
      authenticator,
    } = await setup();

    const created = await createAccount(
      {
        accounts,
        apiKeys,
        clock: new FakeClock(),
        ids: sequentialIds('custom'),
        keys: {
          ...predictableKeys(),
          randomSecret: () => 'C'.repeat(43),
        },
      },
      {
        name: 'Custom',
        rateLimit: {
          perSecond: 2,
          burst: 5,
        },
      },
    );

    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await authenticator.authenticate(created.apiKey)).toEqual({
        accountId: created.account.id,
        rateLimit: {
          perSecond: 2,
          burst: 5,
        },
      });
    }

    expect(apiKeys.lookups).toBe(1);
  });

  it.each([
    '',
    'mgw_short',
    `xyz_${'A'.repeat(43)}`,
    `mgw_${'A'.repeat(42)}!`,
  ])('refuses the malformed key %j without a lookup', async (key) => {
    const {
      apiKeys,
      authenticator,
    } = await setup();

    await expect(authenticator.authenticate(key)).rejects.toThrow(new ApplicationError(
      'unauthenticated',
      'a valid API key is required',
    ));

    expect(apiKeys.lookups).toBe(0);
  });

  it('refuses an unknown key', async () => {
    const { authenticator } = await setup();

    await expect(authenticator.authenticate(UNKNOWN_API_KEY)).rejects.toMatchObject({ code: 'unauthenticated' });
  });

  it('answers a second request from the cache', async () => {
    const {
      apiKeys,
      authenticator,
      created,
    } = await setup();

    await authenticator.authenticate(created.apiKey);
    await authenticator.authenticate(created.apiKey);

    expect(apiKeys.lookups).toBe(1);
  });

  it('caches a refusal too', async () => {
    const {
      apiKeys,
      authenticator,
    } = await setup();

    await expect(authenticator.authenticate(UNKNOWN_API_KEY)).rejects.toThrow();
    await expect(authenticator.authenticate(UNKNOWN_API_KEY)).rejects.toThrow();

    expect(apiKeys.lookups).toBe(1);
  });

  it('keeps accepting a revoked key until the TTL passes, then refuses it', async () => {
    const {
      apiKeys,
      authenticator,
      clock,
      created,
    } = await setup(30_000);

    await authenticator.authenticate(created.apiKey);

    await apiKeys.revoke(
      created.apiKeyId,
      clock.now(),
    );

    clock.advance(29_999);

    expect(await authenticator.authenticate(created.apiKey)).toMatchObject({ accountId: created.account.id });

    clock.advance(1);

    await expect(authenticator.authenticate(created.apiKey)).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(apiKeys.lookups).toBe(2);
  });

  it('looks up every request when the TTL is 0', async () => {
    const {
      apiKeys,
      authenticator,
      created,
    } = await setup(0);

    await authenticator.authenticate(created.apiKey);
    await authenticator.authenticate(created.apiKey);

    expect(apiKeys.lookups).toBe(2);
  });

  it('drops the oldest entry once it holds 10 000, so the cache stays bounded', async () => {
    const {
      apiKeys,
      authenticator,
      created,
    } = await setup();

    await authenticator.authenticate(created.apiKey);

    for (let index = 0; index < 10_000; index += 1) {
      await expect(authenticator.authenticate(`mgw_${String(index).padStart(
        43,
        'B',
      )}`)).rejects.toThrow();
    }

    const lookupsBefore = apiKeys.lookups;

    await authenticator.authenticate(created.apiKey);

    expect(apiKeys.lookups).toBe(lookupsBefore + 1);
  });
});

describe('getAccount', () => {
  it('gives the stored account', async () => {
    const {
      accounts,
      created,
    } = await setup();

    expect(await getAccount(
      accounts,
      created.account.id,
    )).toEqual(created.account);
  });

  it('throws not_found for an account that does not exist', async () => {
    const { accounts } = await setup();

    await expect(getAccount(
      accounts,
      'missing',
    )).rejects.toMatchObject({
      name: 'ApplicationError',
      code: 'not_found',
    });
  });
});
