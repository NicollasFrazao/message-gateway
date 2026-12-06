import type { Message } from './message.js';

/** FNV-1a, 128-bit variant: the offset basis and the prime its specification gives. */
const FNV_OFFSET_BASIS = 0x6c62272e07bb014262b821756295c58dn;

const FNV_PRIME = 0x0000000001000000000000000000013bn;

/** The low 128 bits, to which every multiplication is cut back. */
const HASH_MASK = 0xffffffffffffffffffffffffffffffffn;

const HEX_RADIX = 16;

/** 128 bits in hexadecimal digits. */
const HASH_HEX_LENGTH = 32;

/** A value that {@link canonicalJson} writes. */
type CanonicalValue = string | number | null | { readonly [key: string]: CanonicalValue };

/**
 * JSON with the keys of every object sorted, so two equal values always give the same text,
 * whatever order their keys were written in.
 */
function canonicalJson(value: CanonicalValue): string {
  if (
    typeof value === 'object'
    && value !== null
  ) {
    const fields = Object.keys(value)
      .sort((
        left,
        right,
      ) => (left < right ? -1 : 1))
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] ?? null)}`);

    return `{${fields.join(',')}}`;
  }

  return JSON.stringify(value);
}

/** The 128-bit FNV-1a hash of the UTF-8 bytes of `text`, in hexadecimal. */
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
 * A stable hash of what a submission asked for: channel, recipient, content, schedule and metadata.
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
 */
export function messageFingerprint(message: Message): string {
  return fnv1a128(canonicalJson({
    channel: message.channel,
    recipient: message.recipient.value,
    content: { ...message.content },
    scheduledAt: message.scheduledAt?.toISOString() ?? null,
    metadata: message.metadata,
  }));
}
