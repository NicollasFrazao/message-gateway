import { Account, DEFAULT_RATE_LIMIT, type RateLimit } from '../domain/account.js';
import { apiKeyFromSecret, apiKeyPrefix } from './api-key.js';
import type { AccountRepository, ApiKeyRepository, Clock, IdGenerator, KeyGenerator } from './ports.js';

/** What creating an account needs. */
export interface CreateAccountDependencies {
  accounts: AccountRepository;
  apiKeys: ApiKeyRepository;
  clock: Clock;
  ids: IdGenerator;
  keys: KeyGenerator;
}

/** The account to create. */
export interface CreateAccountInput {
  name: string;
  /** {@link DEFAULT_RATE_LIMIT} when left out. */
  rateLimit?: RateLimit;
}

/** A new account and its first API key, the only time the key is ever available in clear. */
export interface CreatedAccount {
  account: Account;
  apiKeyId: string;
  /** The key to hand to the client; only its hash is stored. */
  apiKey: string;
}

/**
 * Creates an account and its first API key.
 *
 * @remarks
 * The key is returned once and never stored: the store keeps its SHA-256 and its first characters.
 * The key is 32 random bytes, so an unsalted hash is enough to make the stored value useless to
 * whoever reads it (see security.md).
 *
 * @throws {@link InvalidAccountError} when the name or the rate limit breaks its rule.
 */
export async function createAccount(
  dependencies: CreateAccountDependencies,
  input: CreateAccountInput,
): Promise<CreatedAccount> {
  const account = Account.create({
    id: dependencies.ids.next(),
    name: input.name,
    rateLimit: input.rateLimit ?? DEFAULT_RATE_LIMIT,
  });

  const apiKey = apiKeyFromSecret(dependencies.keys.randomSecret());
  const apiKeyId = dependencies.ids.next();

  await dependencies.accounts.create(account);

  await dependencies.apiKeys.create({
    id: apiKeyId,
    accountId: account.id,
    keyHash: dependencies.keys.sha256(apiKey),
    keyPrefix: apiKeyPrefix(apiKey),
    createdAt: dependencies.clock.now(),
  });

  return {
    account,
    apiKeyId,
    apiKey,
  };
}
