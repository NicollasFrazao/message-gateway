import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { IdempotencyRecord, IdempotencyStore } from '../../src/application/ports.js';
import { ACCEPTED_AT, preparedResponse } from '../support/messages.js';
import type { ContractCase } from './contract-case.js';

/** What the contract needs from each adapter's test file. */
export interface IdempotencyStoreFixture {
  store: IdempotencyStore;
  /** Makes an account the keys can belong to, and gives its id. */
  existingAccount: () => Promise<string>;
}

/** A record of `accountId` under a fresh key, unless one is given. */
function newRecord(
  accountId: string,
  key = `key-${randomUUID()}`,
): IdempotencyRecord {
  return {
    accountId,
    key,
    fingerprint: '0123456789abcdef0123456789abcdef',
    response: preparedResponse(),
    createdAt: ACCEPTED_AT,
  };
}

/** The behaviour every {@link IdempotencyStore} shares; each adapter's test file runs every case. */
export const idempotencyStoreContract: readonly ContractCase<IdempotencyStoreFixture>[] = [
  {
    name: 'finds nothing under a key never saved',
    check: async ({
      store,
      existingAccount,
    }) => {
      expect(await store.find(
        await existingAccount(),
        'never-used',
      )).toBeNull();
    },
  },
  {
    name: 'gives back the saved record with the response bytes unchanged',
    check: async ({
      store,
      existingAccount,
    }) => {
      const record = newRecord(await existingAccount());

      await store.save(record);

      const found = await store.find(
        record.accountId,
        record.key,
      );

      expect(found).toEqual(record);
      expect(found?.response.body).toBe(record.response.body);
    },
  },
  {
    name: 'keeps keys apart per account',
    check: async ({
      store,
      existingAccount,
    }) => {
      const record = newRecord(await existingAccount());
      const other = await existingAccount();

      await store.save(record);

      expect(await store.find(
        other,
        record.key,
      )).toBeNull();

      await store.save(newRecord(
        other,
        record.key,
      ));

      expect(await store.find(
        other,
        record.key,
      )).toMatchObject({ accountId: other });
    },
  },
  {
    name: 'refuses the same key twice in one account',
    check: async ({
      store,
      existingAccount,
    }) => {
      const record = newRecord(await existingAccount());

      await store.save(record);

      await expect(store.save({
        ...record,
        fingerprint: 'ffffffffffffffffffffffffffffffff',
      })).rejects.toThrow();

      expect(await store.find(
        record.accountId,
        record.key,
      )).toEqual(record);
    },
  },
  {
    name: 'takes a key no transaction holds',
    check: async ({
      store,
      existingAccount,
    }) => {
      expect(await store.tryLock(
        await existingAccount(),
        'free',
      )).toBe(true);
    },
  },
];
