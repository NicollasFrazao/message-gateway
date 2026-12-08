/** How large a string map may be. */
export interface StringMapLimits {
  /** What the map is, for the error messages (`metadata`, `push data`). */
  name: string;
  maxEntries: number;
  maxKeyLength: number;
  maxValueLength: number;
}

/**
 * Checks that `input` is a flat map of strings within `limits`, and returns a frozen copy.
 *
 * @remarks
 * The input is typed loosely on purpose: it comes from a request body, and a nested object or a
 * number among the values is a refusal here rather than a surprise downstream.
 *
 * @param input - The map as submitted.
 * @param limits - How many entries, and how long each key and value, are allowed.
 * @param refuse - Builds the error to throw, so each caller throws its own typed error.
 *
 * @throws Whatever `refuse` returns, when the map has too many entries, an empty or too long key,
 * a value that is not a string, or a value that is too long.
 */
export function parseStringMap(
  input: Readonly<Record<string, unknown>>,
  limits: StringMapLimits,
  refuse: (reason: string) => Error,
): Readonly<Record<string, string>> {
  const entries = Object.entries(input);

  if (entries.length > limits.maxEntries) {
    throw refuse(`${limits.name} has at most ${limits.maxEntries} entries`);
  }

  const parsed: Record<string, string> = {};

  for (const [
    key,
    value,
  ] of entries) {
    if (
      key.length === 0
      || key.length > limits.maxKeyLength
    ) {
      throw refuse(`${limits.name} keys have 1 to ${limits.maxKeyLength} characters`);
    }

    if (typeof value !== 'string') {
      throw refuse(`${limits.name} values are strings; "${key}" is not`);
    }

    if (value.length > limits.maxValueLength) {
      throw refuse(`${limits.name} values have at most ${limits.maxValueLength} characters; "${key}" has more`);
    }

    parsed[key] = value;
  }

  return Object.freeze(parsed);
}
