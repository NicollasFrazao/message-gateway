import { createHash, randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { ApiKeyRecord, ApiKeyRepository } from '../../src/application/ports.js';
import type { RateLimit } from '../../src/domain/account.js';
import type { ContractCase } from './contract-case.js';

/** What the contract needs from each adapter's test file. */
export interface ApiKeyRepositoryFixture {
  keys: ApiKeyRepository;
  /** Makes an account the keys can belong to, with this rate limit, and gives its id. */
  existingAccount: (rateLimit: RateLimit) => Promise<string>;
}

/** The rate limit of the accounts the contract makes, which a lookup must read back. */
const RATE_LIMIT: RateLimit = {
  perSecond: 3,
  burst: 7,
};

const CREATED_AT = new Date('2026-12-06T10:00:00.000Z');
const REVOKED_AT = new Date('2026-12-06T11:00:00.000Z');

/** A key record with a fresh id and a fresh hash. */
function newKey(accountId: string): ApiKeyRecord {
  return {
    id: `key-${randomUUID()}`,
    accountId,
    keyHash: createHash('sha256').update(randomUUID()).digest(),
    keyPrefix: 'mgw_abcdefgh',
    createdAt: CREATED_AT,
  };
}

/** The behaviour every {@link ApiKeyRepository} shares; each adapter's test file runs every case. */
export const apiKeyRepositoryContract: readonly ContractCase<ApiKeyRepositoryFixture>[] = [
  {
    name: 'finds an active key by its hash, with the rate limit of its account',
    check: async ({
      keys,
      existingAccount,
    }) => {
      const key = newKey(await existingAccount(RATE_LIMIT));

      await keys.create(key);

      expect(await keys.findActiveByHash(Uint8Array.from(key.keyHash))).toEqual({
        id: key.id,
        accountId: key.accountId,
        rateLimit: RATE_LIMIT,
      });
    },
  },
  {
    name: 'finds nothing for a hash it never stored',
    check: async ({ keys }) => {
      expect(await keys.findActiveByHash(createHash('sha256').update(randomUUID()).digest())).toBeNull();
    },
  },
  {
    name: 'stops finding a key once it is revoked, and revoking it again changes nothing',
    check: async ({
      keys,
      existingAccount,
    }) => {
      const key = newKey(await existingAccount(RATE_LIMIT));

      await keys.create(key);

      await keys.revoke(
        key.id,
        REVOKED_AT,
      );

      await keys.revoke(
        key.id,
        new Date('2026-12-06T12:00:00.000Z'),
      );

      expect(await keys.findActiveByHash(key.keyHash)).toBeNull();
    },
  },
  {
    name: 'revokes only the key it is asked to',
    check: async ({
      keys,
      existingAccount,
    }) => {
      const accountId = await existingAccount(RATE_LIMIT);
      const revoked = newKey(accountId);
      const kept = newKey(accountId);

      await keys.create(revoked);
      await keys.create(kept);

      await keys.revoke(
        revoked.id,
        REVOKED_AT,
      );

      expect(await keys.findActiveByHash(kept.keyHash)).toEqual({
        id: kept.id,
        accountId,
        rateLimit: RATE_LIMIT,
      });
    },
  },
  {
    name: 'ignores the revocation of a key it never stored',
    check: async ({ keys }) => {
      await expect(keys.revoke(
        `key-${randomUUID()}`,
        REVOKED_AT,
      )).resolves.toBeUndefined();
    },
  },
  {
    name: 'refuses a second key with the same hash',
    check: async ({
      keys,
      existingAccount,
    }) => {
      const accountId = await existingAccount(RATE_LIMIT);
      const key = newKey(accountId);

      await keys.create(key);

      await expect(keys.create({
        ...newKey(accountId),
        keyHash: key.keyHash,
      })).rejects.toThrow();
    },
  },
];
