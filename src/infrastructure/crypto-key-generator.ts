import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IdGenerator, KeyGenerator } from '../application/ports.js';

/** The size of an API key secret: 256 bits. */
const SECRET_BYTES = 32;

/** API key randomness and hashing from `node:crypto`. */
export const cryptoKeyGenerator: KeyGenerator = {
  /** {@inheritDoc KeyGenerator.randomSecret} */
  randomSecret: () => randomBytes(SECRET_BYTES).toString('base64url'),
  /** {@inheritDoc KeyGenerator.sha256} */
  sha256: (text) => createHash('sha256').update(
    text,
    'utf8',
  ).digest(),
};

/** Random (version 4) UUIDs from `node:crypto`. */
export const uuidIdGenerator: IdGenerator = {
  /** {@inheritDoc IdGenerator.next} */
  next: () => randomUUID(),
};
