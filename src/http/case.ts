/** A segment of a path into a JSON value: a property name or an array index. */
export type PathSegment = string | number;

/** Stands for every element of an array in a {@link FreeFormMaps} tree. */
export const EVERY_ITEM = '[]';

/**
 * Where the free-form maps are in a JSON value, as a tree of the camelCase property names that lead
 * to them ({@link EVERY_ITEM} for every element of an array). The keys of a free-form map are the
 * client's data and keep their spelling both ways.
 *
 * @example
 * A message's metadata and push data: `metadata` and `content` below the root, `isMap` on `metadata`,
 * and `data` below `content` with `isMap`.
 */
export interface FreeFormMaps {
  /** Whether the value at this place is a free-form map. */
  readonly isMap: boolean;
  /** The places further down that hold one, by camelCase property name. */
  readonly below: Readonly<Partial<Record<string, FreeFormMaps>>>;
}

/** Returns the part of `maps` under `segment`: the camelCase property name, or an array index. */
function freeFormMapsUnder(
  maps: FreeFormMaps | undefined,
  segment: PathSegment,
): FreeFormMaps | undefined {
  if (maps?.isMap === true) {
    return maps;
  }

  return maps?.below[typeof segment === 'number' ? EVERY_ITEM : segment];
}

const SNAKE_SEPARATOR = /_([a-z])/gu;
const UPPER_CASE_LETTER = /[A-Z]/gu;

/** Converts a snake_case key to camelCase: `rate_limit_per_second` to `rateLimitPerSecond`. */
export function snakeToCamel(key: string): string {
  return key.replace(
    SNAKE_SEPARATOR,
    (
      _match,
      letter: string,
    ) => letter.toUpperCase(),
  );
}

/** Converts a camelCase key to snake_case: `rateLimitPerSecond` to `rate_limit_per_second`. */
export function camelToSnake(key: string): string {
  return key.replace(
    UPPER_CASE_LETTER,
    (letter) => `_${letter.toLowerCase()}`,
  );
}

/**
 * Tells whether `value` is a plain object, the only kind whose keys are renamed.
 *
 * @remarks
 * A dictionary whose prototype is an empty object with no prototype of its own counts too: Fastify's
 * query string parser builds the query that way, and without it a query parameter such as
 * `created_from` would never be renamed.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (
    typeof value !== 'object'
    || value === null
  ) {
    return false;
  }

  const prototype: unknown = Object.getPrototypeOf(value);

  return prototype === Object.prototype
    || prototype === null
    || (typeof prototype === 'object'
      && Object.getPrototypeOf(prototype) === null
      && Object.keys(prototype).length === 0);
}

/** How keys are renamed: the new spelling, and the camelCase name a key is looked up by in a {@link FreeFormMaps} tree. */
interface Renaming {
  rename: (key: string) => string;
  camelName: (key: string) => string;
}

/** Renames every key of every plain object inside `value`, arrays included, except inside its free-form maps. */
function renameKeys(
  value: unknown,
  renaming: Renaming,
  maps: FreeFormMaps | undefined,
): unknown {
  if (maps?.isMap === true) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item: unknown) => renameKeys(
      item,
      renaming,
      freeFormMapsUnder(
        maps,
        0,
      ),
    ));
  }

  if (!isPlainObject(value)) {
    return value;
  }

  return Object.fromEntries(Object.entries(value).map(([
    key,
    item,
  ]) => [
    renaming.rename(key),
    renameKeys(
      item,
      renaming,
      freeFormMapsUnder(
        maps,
        renaming.camelName(key),
      ),
    ),
  ]));
}

/** Copies `value` with every key in camelCase, but those of its free-form maps: a request as the handlers read it. */
export function toCamelCase(
  value: unknown,
  maps?: FreeFormMaps,
): unknown {
  return renameKeys(
    value,
    {
      rename: snakeToCamel,
      camelName: snakeToCamel,
    },
    maps,
  );
}

/** Copies `value` with every key in snake_case, but those of its free-form maps: a response as it goes on the wire. */
export function toSnakeCase(
  value: unknown,
  maps?: FreeFormMaps,
): unknown {
  return renameKeys(
    value,
    {
      rename: camelToSnake,
      camelName: (key) => key,
    },
    maps,
  );
}

/**
 * Lists the paths of the keys in `value` that are not written in snake_case, outside its free-form maps.
 *
 * @remarks
 * A key is snake_case when turning it into camelCase and back gives it again. One that does not,
 * such as `rateLimit`, would otherwise reach a handler as the property `rate_limit` names, so it is
 * reported as unknown instead of being accepted under a second spelling. The keys of a free-form map
 * are the client's data, so any spelling is theirs to choose.
 */
export function nonSnakeCaseKeys(
  value: unknown,
  maps?: FreeFormMaps,
  path: readonly PathSegment[] = [],
): PathSegment[][] {
  if (maps?.isMap === true) {
    return [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((
      item: unknown,
      index,
    ) => nonSnakeCaseKeys(
      item,
      freeFormMapsUnder(
        maps,
        index,
      ),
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
      freeFormMapsUnder(
        maps,
        snakeToCamel(key),
      ),
      keyPath,
    );
  });
}

/** Rewrites a path into a request as the handlers read it, written the way the client sent it: a free-form map's keys as they are. */
export function toWirePath(
  path: readonly PathSegment[],
  maps?: FreeFormMaps,
): PathSegment[] {
  let current = maps;

  return path.map((segment) => {
    const wireSegment = typeof segment === 'string' && current?.isMap !== true ? camelToSnake(segment) : segment;

    current = freeFormMapsUnder(
      current,
      segment,
    );

    return wireSegment;
  });
}

/** Builds the JSON Pointer (RFC 6901) of `path`: `/recipients/0/address`, or `''` for the whole document. */
export function toJsonPointer(path: readonly PathSegment[]): string {
  return path.map((segment) => `/${String(segment).replaceAll(
    '~',
    '~0',
  ).replaceAll(
    '/',
    '~1',
  )}`).join('');
}
