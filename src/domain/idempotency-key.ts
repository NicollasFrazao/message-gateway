import { InvalidIdempotencyKeyError } from './errors.js';

/** The longest idempotency key, in characters; the `idempotency_keys` CHECK repeats it. */
export const IDEMPOTENCY_KEY_MAX_LENGTH = 255;

/**
 * Checks an idempotency key as a client sent it: 1 to {@link IDEMPOTENCY_KEY_MAX_LENGTH} characters.
 *
 * @remarks
 * The key is the client's, so its content is not interpreted: a UUID, a hash or an order number all
 * work. Characters are counted as code points, the way PostgreSQL's `length` counts them.
 *
 * @throws {@link InvalidIdempotencyKeyError} When it is empty or too long.
 */
export function parseIdempotencyKey(input: string): string {
  const length = Array.from(input).length;

  if (
    length === 0
    || length > IDEMPOTENCY_KEY_MAX_LENGTH
  ) {
    throw new InvalidIdempotencyKeyError(`an idempotency key has 1 to ${IDEMPOTENCY_KEY_MAX_LENGTH} characters`);
  }

  return input;
}
