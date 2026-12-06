import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { AccountRepository } from '../../src/application/ports.js';
import { Account } from '../../src/domain/account.js';
import type { ContractCase } from './contract-case.js';

/** An account with a fresh id, so suites sharing one database never collide. */
function newAccount(name = 'Acme'): Account {
  return Account.create({
    id: `acct-${randomUUID()}`,
    name,
    rateLimit: {
      perSecond: 5,
      burst: 15,
    },
  });
}

/** The behaviour every {@link AccountRepository} shares; each adapter's test file runs every case. */
export const accountRepositoryContract: readonly ContractCase<AccountRepository>[] = [
  {
    name: 'finds an account it stored, with every field',
    check: async (accounts) => {
      const account = newAccount('Acme Ltd');

      await accounts.create(account);

      expect(await accounts.findById(account.id)).toEqual(account);
    },
  },
  {
    name: 'finds nothing for an id it never stored',
    check: async (accounts) => {
      expect(await accounts.findById(`acct-${randomUUID()}`)).toBeNull();
    },
  },
  {
    name: 'refuses a second account with the same id',
    check: async (accounts) => {
      const account = newAccount();

      await accounts.create(account);

      await expect(accounts.create(account)).rejects.toThrow();
    },
  },
];
