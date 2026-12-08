import type { Account } from '../domain/account.js';
import { ApplicationError } from './errors.js';
import type { AccountRepository } from './ports.js';

/**
 * Returns the account with this id.
 *
 * @throws {@link ApplicationError} `not_found` when there is none, such as an account deleted after its key was cached.
 */
export async function getAccount(
  accounts: AccountRepository,
  accountId: string,
): Promise<Account> {
  const account = await accounts.findById(accountId);

  if (account === null) {
    throw new ApplicationError(
      'not_found',
      'the account does not exist',
    );
  }

  return account;
}
