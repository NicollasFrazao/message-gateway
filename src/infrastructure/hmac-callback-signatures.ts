import { createHmac, timingSafeEqual } from 'node:crypto';
import type { CallbackSignatures } from '../application/ports.js';

/** What a signature starts with: the name of its hash. */
const SIGNATURE_PREFIX = 'sha256=';

/** Computes the signature of a callback, as `sha256=<hex>`. */
function sign(
  secret: string,
  timestamp: number,
  rawBody: string,
): string {
  const digest = createHmac(
    'sha256',
    secret,
  ).update(
    `${timestamp}.${rawBody}`,
    'utf8',
  ).digest('hex');

  return `${SIGNATURE_PREFIX}${digest}`;
}

/** Callback signatures with `node:crypto`: HMAC-SHA256, compared with `timingSafeEqual`. */
export const hmacCallbackSignatures: CallbackSignatures = {
  /** {@inheritDoc CallbackSignatures.sign} */
  sign,
  /** {@inheritDoc CallbackSignatures.verify} */
  verify: (
    secret,
    timestamp,
    rawBody,
    signature,
  ) => {
    const expected = Buffer.from(
      sign(
        secret,
        timestamp,
        rawBody,
      ),
      'utf8',
    );

    const given = Buffer.from(
      signature,
      'utf8',
    );

    // timingSafeEqual throws on buffers of different lengths; the length of a signature is no secret.
    return expected.length === given.length
      && timingSafeEqual(
        expected,
        given,
      );
  },
};
