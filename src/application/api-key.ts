/** What every API key starts with, so a leaked key is recognisable in logs and by secret scanners. */
const API_KEY_MARKER = 'mgw_';

/** How many characters of a key are stored in clear, to tell keys apart: the marker and 8 more. */
const KEY_PREFIX_LENGTH = 12;

/** Base64url of 32 bytes, without padding, is 43 characters. */
const SECRET_LENGTH = 43;

/** The shape of a key: the marker, then 32 random bytes in base64url. */
const API_KEY_PATTERN = new RegExp(
  `^${API_KEY_MARKER}[A-Za-z0-9_-]{${SECRET_LENGTH}}$`,
  'u',
);

/** Builds a key from a secret of {@link KeyGenerator.randomSecret}. */
export function apiKeyFromSecret(secret: string): string {
  return `${API_KEY_MARKER}${secret}`;
}

/** Returns the part of a key kept in clear next to its hash. */
export function apiKeyPrefix(key: string): string {
  return key.slice(
    0,
    KEY_PREFIX_LENGTH,
  );
}

/** Tells whether `candidate` has the shape of an API key; one that does not is refused without a lookup. */
export function isWellFormedApiKey(candidate: string): boolean {
  return API_KEY_PATTERN.test(candidate);
}
