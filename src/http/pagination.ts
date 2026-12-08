import { z } from 'zod';

/** The fewest items a client may ask a page for. */
const MIN_PAGE_LIMIT = 1;

/** The most items a client may ask a page for. */
const MAX_PAGE_LIMIT = 100;

/** The items a page holds when the client names no limit. */
const DEFAULT_PAGE_LIMIT = 50;

/** The query parameter that carries the cursor. */
const CURSOR_PARAMETER = 'cursor';

/** The first element of an event cursor, which tells it apart from a `[created_at, id]` one. */
const EVENT_CURSOR_TAG = 'seq';

/**
 * The largest `seq` an event cursor may hold: the top of PostgreSQL's `integer`, the type of
 * `message_events.seq`. A larger one would fail the query's cast instead of being a 422.
 */
const MAX_EVENT_SEQ = 2_147_483_647;

/** Where a page resumes: just past the item created at `createdAt` with this id, in the order of its list. */
export interface PageCursor {
  readonly createdAt: Date;
  readonly id: string;
}

/**
 * Encodes the opaque cursor of `position`: base64url of the JSON `[created_at, id]`.
 *
 * @remarks
 * Clients must treat it as opaque; its content may change without notice, and a cursor the API did
 * not issue is refused.
 */
export function encodeCursor(position: PageCursor): string {
  return Buffer.from(JSON.stringify([
    position.createdAt.toISOString(),
    position.id,
  ])).toString('base64url');
}

/** Tells whether `value` is the decoded `[created_at, id]` pair of a cursor. */
function isCursorPair(value: unknown): value is [string, string] {
  return Array.isArray(value)
    && value.length === 2
    && value.every((part) => typeof part === 'string');
}

/** Decodes the JSON a cursor holds from base64url, or `undefined` when it holds none. */
function parseCursorJson(cursor: string): unknown {
  try {
    return JSON.parse(Buffer.from(
      cursor,
      'base64url',
    ).toString('utf8'));
  } catch {
    return undefined;
  }
}

/** Decodes the position a cursor holds, or `null` when it is not one {@link encodeCursor} wrote. */
export function decodeCursor(cursor: string): PageCursor | null {
  const decoded = parseCursorJson(cursor);

  if (!isCursorPair(decoded)) {
    return null;
  }

  const [
    createdAt,
    id,
  ] = decoded;

  const date = new Date(createdAt);

  if (
    Number.isNaN(date.getTime())
    || id.length === 0
  ) {
    return null;
  }

  return {
    createdAt: date,
    id,
  };
}

/**
 * Encodes the opaque cursor of the event with this `seq`: base64url of the JSON `["seq", seq]`.
 *
 * @remarks
 * Events are ordered by their `seq` alone, so their cursor holds nothing else; the tag keeps a cursor
 * of another list from decoding as one of events.
 */
export function encodeEventCursor(seq: number): string {
  return Buffer.from(JSON.stringify([
    EVENT_CURSOR_TAG,
    seq,
  ])).toString('base64url');
}

/** Decodes the `seq` an event cursor holds, or `null` when it is not one {@link encodeEventCursor} wrote. */
export function decodeEventCursor(cursor: string): number | null {
  const decoded = parseCursorJson(cursor);

  if (
    !Array.isArray(decoded)
    || decoded.length !== 2
    || decoded[0] !== EVENT_CURSOR_TAG
  ) {
    return null;
  }

  const seq: unknown = decoded[1];

  if (
    typeof seq !== 'number'
    || !Number.isSafeInteger(seq)
    || seq < 1
    || seq > MAX_EVENT_SEQ
  ) {
    return null;
  }

  return seq;
}

/** The `limit` query parameter of a paginated list: 1 to 100, 50 by default. */
const limitParameter = z.coerce
  .number()
  .int()
  .min(MIN_PAGE_LIMIT)
  .max(MAX_PAGE_LIMIT)
  .default(DEFAULT_PAGE_LIMIT)
  .describe(`The most items in the page, ${MIN_PAGE_LIMIT} to ${MAX_PAGE_LIMIT}; ${DEFAULT_PAGE_LIMIT} by default.`);

/** Builds the `cursor` query parameter, decoded by `decode`; a cursor it refuses is an issue at `/cursor`. */
function cursorParameter<Position>(decode: (cursor: string) => Position | null) {
  return z
    .string()
    .refine(
      (cursor) => decode(cursor) !== null,
      { error: 'not a cursor this API issued; use the next_cursor of the page before' },
    )
    // The refinement has refused every cursor that does not decode, so NEVER is never reached.
    .transform((cursor) => decode(cursor) ?? z.NEVER)
    .optional()
    .describe('Where the page starts: the `next_cursor` of the page before. The first page when left out.');
}

/**
 * The query parameters of a paginated list: `limit` (1 to 100, 50 by default) and `cursor`, the
 * `next_cursor` of the page before.
 *
 * @remarks
 * A cursor that does not decode is a 422 pointing at `/cursor`, like any other invalid parameter.
 */
export const paginationQuery = {
  limit: limitParameter,
  cursor: cursorParameter(decodeCursor),
};

/** The query parameters of the list of a message's events: {@link paginationQuery}, with an event cursor. */
export const eventPaginationQuery = {
  limit: limitParameter,
  cursor: cursorParameter(decodeEventCursor),
};

/** Builds the schema of the body of a page: the items, and the cursor of the next page, `null` on the last one. */
export function pageSchema<Item extends z.ZodType>(item: Item): z.ZodObject<{
  data: z.ZodArray<Item>;
  nextCursor: z.ZodNullable<z.ZodString>;
}> {
  return z.strictObject({
    data: z.array(item),
    nextCursor: z
      .string()
      .nullable()
      .describe('Where the next page starts, to send back as `cursor`; `null` on the last page.'),
  });
}

/**
 * Builds the `Link` header (RFC 8288) of the next page: the request's own path and query, with
 * `cursor` set to the next page's.
 *
 * @param requestUrl - The path and query of the request, as received.
 * @param nextCursor - The opaque position the next page starts after, as the previous page answered it.
 */
export function nextPageLink(
  requestUrl: string,
  nextCursor: string,
): string {
  const separator = requestUrl.indexOf('?');

  const path = separator === -1 ? requestUrl : requestUrl.slice(
    0,
    separator,
  );

  const parameters = new URLSearchParams(separator === -1 ? '' : requestUrl.slice(separator + 1));

  parameters.set(
    CURSOR_PARAMETER,
    nextCursor,
  );

  return `<${path}?${parameters.toString()}>; rel="next"`;
}
