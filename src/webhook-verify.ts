// The webhook signature, as a receiver verifies it. This module stands alone: its only import is
// `node:crypto`, so a client can copy it into its own code base as it is, and the gateway's
// dispatcher signs with the same functions (ADR 0016).
import { createHmac, timingSafeEqual } from 'node:crypto';

/** How far, in seconds, a signature's timestamp may be from the receiver's clock by default. */
const DEFAULT_TOLERANCE_SECONDS = 300;

/** Milliseconds in one second, to read the clock in Unix seconds. */
const MS_PER_SECOND = 1000;

/** What separates the entries of a header. */
const ENTRY_SEPARATOR = ',';

/** What separates the key of an entry from its value. */
const KEY_VALUE_SEPARATOR = '=';

/** The key of the timestamp entry. */
const TIMESTAMP_KEY = 't';

/** The key of a signature entry: the HMAC-SHA256 scheme. */
const SIGNATURE_KEY = 'v1';

/** A timestamp: Unix seconds, digits only. */
const TIMESTAMP_PATTERN = /^\d+$/;

/** A signature: the 64 hex digits of an HMAC-SHA256. */
const SIGNATURE_PATTERN = /^[\da-f]{64}$/i;

/** A raw body as the receiver holds it: the text, or the bytes as they came off the wire. */
export type WebhookBody = string | Uint8Array;

/** How {@link verify} judges a signature's timestamp. */
export interface VerifyOptions {
  /** How far the timestamp may be from `nowSeconds`, in the past or the future, in seconds; 300 when left out. */
  readonly toleranceSeconds?: number;
  /** The receiver's clock, in Unix seconds; the system clock when left out. */
  readonly nowSeconds?: number;
}

/** A header split into its timestamp and its signatures. */
interface ParsedHeader {
  readonly timestamp: number;
  readonly signatures: readonly string[];
}

/** Computes the hex HMAC-SHA256 of `<timestamp>.<raw body>` under one secret. */
function digestOf(
  secret: string,
  timestamp: number,
  rawBody: WebhookBody,
): string {
  const hmac = createHmac(
    'sha256',
    secret,
  ).update(
    `${timestamp}.`,
    'utf8',
  );

  // A string body is hashed as UTF-8, which is what the bytes on the wire were.
  return (typeof rawBody === 'string'
    ? hmac.update(
        rawBody,
        'utf8',
      )
    : hmac.update(rawBody)).digest('hex');
}

/**
 * Returns the `X-Webhook-Signature` header of a delivery: `t=<unix seconds>,v1=<hex>`, with one
 * `v1` entry per secret, in the order given.
 *
 * @remarks
 * Each `v1` is the HMAC-SHA256 of `<t>.<raw body>` under one secret. During the overlap of a rotation
 * the gateway passes the current secret first and the previous one after it, so a receiver verifies
 * with whichever it holds.
 *
 * @param secrets - The webhook's valid secrets, current first.
 * @param rawBody - The body exactly as sent.
 * @param nowSeconds - When the delivery is signed, in Unix seconds.
 *
 * @throws {@link RangeError} When `secrets` is empty: a header without a signature verifies nowhere.
 */
export function sign(
  secrets: readonly string[],
  rawBody: WebhookBody,
  nowSeconds: number,
): string {
  if (secrets.length === 0) {
    throw new RangeError('A webhook signature needs at least one secret.');
  }

  const signatures = secrets.map((secret) => `${SIGNATURE_KEY}=${digestOf(
    secret,
    nowSeconds,
    rawBody,
  )}`);

  return [
    `${TIMESTAMP_KEY}=${nowSeconds}`,
    ...signatures,
  ].join(ENTRY_SEPARATOR);
}

/** Splits a header into its timestamp and signatures, or `null` when it is malformed. */
function parseHeader(header: string): ParsedHeader | null {
  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const entry of header.split(ENTRY_SEPARATOR)) {
    const separatorAt = entry.indexOf(KEY_VALUE_SEPARATOR);

    if (separatorAt === -1) {
      return null;
    }

    const key = entry.slice(
      0,
      separatorAt,
    );

    const value = entry.slice(separatorAt + 1);

    if (key === TIMESTAMP_KEY) {
      if (
        timestamp !== null
        || !TIMESTAMP_PATTERN.test(value)
      ) {
        return null;
      }

      timestamp = Number(value);
    } else if (key === SIGNATURE_KEY) {
      if (!SIGNATURE_PATTERN.test(value)) {
        return null;
      }

      signatures.push(value);
    }

    // Any other key belongs to a scheme this verifier does not know, and is ignored.
  }

  if (
    timestamp === null
    || signatures.length === 0
  ) {
    return null;
  }

  return {
    timestamp,
    signatures,
  };
}

/**
 * Tells whether a webhook delivery was signed with `secret`: its header is well formed, its timestamp
 * is within the tolerance of the receiver's clock, and one of its `v1` entries is the signature of
 * the raw body.
 *
 * @remarks
 * The digests are compared with `timingSafeEqual`, so the time a refusal takes says nothing about how
 * close a guess was. A timestamp exactly `toleranceSeconds` away is accepted; one further, in the past
 * (a replay) or the future, is refused. It never throws: anything it cannot make sense of, a missing
 * header included, is a refusal.
 *
 * @param secret - The webhook's signing secret, as the receiver holds it.
 * @param rawBody - The body exactly as received, before any parsing.
 * @param header - The `X-Webhook-Signature` header.
 * @param options - The tolerance and the receiver's clock.
 *
 * @returns `true` only when the delivery can be trusted.
 */
export function verify(
  secret: string,
  rawBody: WebhookBody,
  header: string,
  options: VerifyOptions = {},
): boolean {
  try {
    const {
      toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
      nowSeconds = Math.floor(Date.now() / MS_PER_SECOND),
    } = options;

    const parsed = parseHeader(header);

    if (
      parsed === null
      || Math.abs(nowSeconds - parsed.timestamp) > toleranceSeconds
    ) {
      return false;
    }

    const expected = Buffer.from(
      digestOf(
        secret,
        parsed.timestamp,
        rawBody,
      ),
      'hex',
    );

    // Every entry is compared, a match or not, so the position of the matching one does not show.
    return parsed.signatures.reduce(
      (
        matched,
        signature,
      ) => timingSafeEqual(
        expected,
        Buffer.from(
          signature,
          'hex',
        ),
      ) || matched,
      false,
    );
  } catch {
    return false;
  }
}
