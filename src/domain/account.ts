import { InvalidAccountError } from './errors.js';
import { IDENTIFIER_MAX_LENGTH } from './message.js';

/** The longest account name, counted after trimming. */
export const ACCOUNT_NAME_MAX_LENGTH = 200;

/**
 * How fast an account may submit: a steady rate and the burst above it.
 *
 * @remarks
 * Read as a token bucket: `burst` tokens at most, refilled at `perSecond` tokens a second.
 */
export interface RateLimit {
  /** Submissions per second, sustained; a positive integer. */
  readonly perSecond: number;
  /** The most submissions accepted at once; an integer, at least `perSecond`. */
  readonly burst: number;
}

/** The rate limit an account gets when its creator names none. */
export const DEFAULT_RATE_LIMIT: RateLimit = Object.freeze({
  perSecond: 10,
  burst: 20,
});

/** What an account is created from. */
export interface AccountInput {
  id: string;
  name: string;
  rateLimit: RateLimit;
}

/**
 * The client that submits messages, with the rate limit it submits under.
 *
 * @remarks
 * Its rules repeat the `CHECK` constraints of `migrations/002_accounts.sql`, so a value that passes
 * here is a row the database accepts.
 */
export class Account {
  /** The account id: 1 to {@link IDENTIFIER_MAX_LENGTH} characters, no surrounding whitespace. */
  readonly id: string;

  /** The display name, trimmed: 1 to {@link ACCOUNT_NAME_MAX_LENGTH} characters. */
  readonly name: string;

  readonly rateLimit: RateLimit;

  private constructor(input: AccountInput) {
    this.id = input.id;
    this.name = input.name;
    this.rateLimit = input.rateLimit;
  }

  /**
   * Validates and creates an account; the name is trimmed.
   *
   * @throws {@link InvalidAccountError} When the id, the name or the rate limit breaks its rule.
   */
  static create(input: AccountInput): Account {
    const name = input.name.trim();

    if (
      input.id.length === 0
      || input.id.length > IDENTIFIER_MAX_LENGTH
      || input.id.trim() !== input.id
    ) {
      throw new InvalidAccountError(`the account id has 1 to ${IDENTIFIER_MAX_LENGTH} characters and no surrounding whitespace`);
    }

    if (
      name.length === 0
      || name.length > ACCOUNT_NAME_MAX_LENGTH
    ) {
      throw new InvalidAccountError(`the account name has 1 to ${ACCOUNT_NAME_MAX_LENGTH} characters`);
    }

    return new Account({
      id: input.id,
      name,
      rateLimit: requireRateLimit(input.rateLimit),
    });
  }
}

/**
 * Checks that the rate is a positive integer and the burst an integer at least as large.
 *
 * @throws {@link InvalidAccountError} When it is not.
 */
function requireRateLimit(rateLimit: RateLimit): RateLimit {
  if (
    !Number.isInteger(rateLimit.perSecond)
    || rateLimit.perSecond <= 0
  ) {
    throw new InvalidAccountError('the rate limit per second is a positive integer');
  }

  if (
    !Number.isInteger(rateLimit.burst)
    || rateLimit.burst < rateLimit.perSecond
  ) {
    throw new InvalidAccountError('the burst is an integer at least as large as the rate limit per second');
  }

  return Object.freeze({
    perSecond: rateLimit.perSecond,
    burst: rateLimit.burst,
  });
}
