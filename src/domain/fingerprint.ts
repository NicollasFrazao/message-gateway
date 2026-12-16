import type { Message, MessageDraft } from './message.js';

/** FNV-1a, 128-bit variant: the offset basis and the prime its specification gives. */
const FNV_OFFSET_BASIS = 0x6c62272e07bb014262b821756295c58dn;

const FNV_PRIME = 0x0000000001000000000000000000013bn;

/** The low 128 bits, to which every multiplication is cut back. */
const HASH_MASK = 0xffffffffffffffffffffffffffffffffn;

const HEX_RADIX = 16;

/** 128 bits in hexadecimal digits. */
const HASH_HEX_LENGTH = 32;

/** A value that {@link canonicalJson} writes. */
type CanonicalValue =
  | string
  | number
  | boolean
  | null
  | Date
  | readonly CanonicalValue[]
  | { readonly [key: string]: CanonicalValue | undefined };

/**
 * Writes JSON with the keys of every object sorted, so two equal values always give the same text,
 * whatever order their keys were written in.
 */
function canonicalJson(value: CanonicalValue): string {
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }

  if (Array.isArray(value)) {
    return `[${(value as readonly CanonicalValue[]).map((item) => canonicalJson(item)).join(',')}]`;
  }

  if (
    typeof value === 'object'
    && value !== null
  ) {
    const object = value as Readonly<Record<string, CanonicalValue | undefined>>;

    const fields = Object.keys(value)
      .sort((
        left,
        right,
      ) => (left < right ? -1 : 1))
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key] ?? null)}`);

    return `{${fields.join(',')}}`;
  }

  return JSON.stringify(value);
}

/** Computes the 128-bit FNV-1a hash of the UTF-8 bytes of `text`, in hexadecimal. */
function fnv1a128(text: string): string {
  let hash = FNV_OFFSET_BASIS;

  for (const byte of new TextEncoder().encode(text)) {
    hash = ((hash ^ BigInt(byte)) * FNV_PRIME) & HASH_MASK;
  }

  return hash.toString(HEX_RADIX).padStart(
    HASH_HEX_LENGTH,
    '0',
  );
}

/**
 * Computes a stable hash of what a submission asked for: channel, recipient, content, schedule, metadata, webhooks and expiry.
 *
 * @remarks
 * It is computed from the validated message, so it sees the normalised values: a phone number
 * written with separators, an e-mail domain in capitals, or metadata keys in another order give the
 * same fingerprint. The message id and the account are left out: the fingerprint tells whether a
 * repeated idempotency key carries the same request as the first time, and the id is the server's.
 *
 * FNV-1a is not a cryptographic hash. It does not need to be: two fingerprints are only ever
 * compared under one account's idempotency key, so a forged collision could only confuse the
 * account that forged it, and an accidental one at 128 bits does not happen.
 *
 * The webhook ids count only when the message names them, so a submission without them hashes as it
 * did before they existed, and the keys stored then keep matching. Their order counts: `[a, b]` and
 * `[b, a]` are different requests. The expiry counts the same way, only when the message names one.
 */
export function messageFingerprint(message: Message): string {
  return fnv1a128(canonicalJson({
    channel: message.channel,
    recipient: message.recipient.value,
    content: { ...message.content },
    scheduledAt: message.scheduledAt?.toISOString() ?? null,
    metadata: message.metadata,
    ...(message.webhookIds === null ? {} : { webhookIds: message.webhookIds }),
    ...(message.expiresAt === null ? {} : { expiresAt: message.expiresAt.toISOString() }),
  }));
}

/** One item of a batch as a client submitted it, before any rule ran: a draft without its ids, and its own key. */
export interface BatchFingerprintItem {
  readonly submission: Omit<MessageDraft, 'id' | 'accountId'>;
  readonly idempotencyKey?: string;
}

/**
 * Computes a stable hash of what a batch submission asked for: every item, in order, with its idempotency key.
 *
 * @remarks
 * Unlike {@link messageFingerprint}, it is computed from the items as submitted, not as validated: a
 * batch may hold items no rule accepts, and those must count too. The same batch sent again gets the
 * same fingerprint, whatever order the keys of its objects were written in; the order of the items
 * matters, as each result answers the item at its position.
 */
export function batchFingerprint(items: readonly BatchFingerprintItem[]): string {
  return fnv1a128(canonicalJson(items as unknown as readonly CanonicalValue[]));
}
