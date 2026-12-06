/** A segment of a path into a JSON value: a property name or an array index. */
export type PathSegment = string | number;

const SNAKE_SEPARATOR = /_([a-z])/gu;
const UPPER_CASE_LETTER = /[A-Z]/gu;

/** `rate_limit_per_second` to `rateLimitPerSecond`. */
export function snakeToCamel(key: string): string {
  return key.replace(
    SNAKE_SEPARATOR,
    (
      _match,
      letter: string,
    ) => letter.toUpperCase(),
  );
}

/** `rateLimitPerSecond` to `rate_limit_per_second`. */
export function camelToSnake(key: string): string {
  return key.replace(
    UPPER_CASE_LETTER,
    (letter) => `_${letter.toLowerCase()}`,
  );
}

/** Whether `value` is a plain object, the only kind whose keys are renamed. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (
    typeof value !== 'object'
    || value === null
  ) {
    return false;
  }

  const prototype: unknown = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
}

/** Renames every key of every plain object inside `value`, arrays included. */
function renameKeys(
  value: unknown,
  rename: (key: string) => string,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item: unknown) => renameKeys(
      item,
      rename,
    ));
  }

  if (!isPlainObject(value)) {
    return value;
  }

  return Object.fromEntries(Object.entries(value).map(([
    key,
    item,
  ]) => [
    rename(key),
    renameKeys(
      item,
      rename,
    ),
  ]));
}

/** A copy of `value` with every key in camelCase: a request as the handlers read it. */
export function toCamelCase(value: unknown): unknown {
  return renameKeys(
    value,
    snakeToCamel,
  );
}

/** A copy of `value` with every key in snake_case: a response as it goes on the wire. */
export function toSnakeCase(value: unknown): unknown {
  return renameKeys(
    value,
    camelToSnake,
  );
}

/**
 * The paths of the keys in `value` that are not written in snake_case.
 *
 * @remarks
 * A key is snake_case when turning it into camelCase and back gives it again. One that does not,
 * such as `rateLimit`, would otherwise reach a handler as the property `rate_limit` names, so it is
 * reported as unknown instead of being accepted under a second spelling.
 */
export function nonSnakeCaseKeys(
  value: unknown,
  path: readonly PathSegment[] = [],
): PathSegment[][] {
  if (Array.isArray(value)) {
    return value.flatMap((
      item: unknown,
      index,
    ) => nonSnakeCaseKeys(
      item,
      [
        ...path,
        index,
      ],
    ));
  }

  if (!isPlainObject(value)) {
    return [];
  }

  return Object.entries(value).flatMap(([
    key,
    item,
  ]) => {
    const keyPath = [
      ...path,
      key,
    ];

    if (camelToSnake(snakeToCamel(key)) !== key) {
      return [keyPath];
    }

    return nonSnakeCaseKeys(
      item,
      keyPath,
    );
  });
}

/** A path into a request as the handlers read it, written the way the client sent it. */
export function toWirePath(path: readonly PathSegment[]): PathSegment[] {
  return path.map((segment) => (typeof segment === 'string' ? camelToSnake(segment) : segment));
}

/** The JSON Pointer (RFC 6901) of `path`: `/recipients/0/address`, or `''` for the whole document. */
export function toJsonPointer(path: readonly PathSegment[]): string {
  return path.map((segment) => `/${String(segment).replaceAll(
    '~',
    '~0',
  ).replaceAll(
    '/',
    '~1',
  )}`).join('');
}
