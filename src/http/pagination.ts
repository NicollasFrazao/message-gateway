import { z } from 'zod';

/** The fewest items a client may ask a page for. */
const MIN_PAGE_LIMIT = 1;

/** The most items a client may ask a page for. */
const MAX_PAGE_LIMIT = 100;

/** The items a page holds when the client names no limit. */
const DEFAULT_PAGE_LIMIT = 50;

/** The query parameter that carries the cursor. */
const CURSOR_PARAMETER = 'cursor';

/** Where a page resumes: just after the item created at `createdAt` with this id. */
export interface PageCursor {
  readonly createdAt: Date;
  readonly id: string;
}

/**
 * The opaque cursor of `position`: base64url of the JSON `[created_at, id]`.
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

/** Whether `value` is the decoded `[created_at, id]` pair of a cursor. */
function isCursorPair(value: unknown): value is [string, string] {
  return Array.isArray(value)
    && value.length === 2
    && value.every((part) => typeof part === 'string');
}

/** The position a cursor holds, or `null` when it is not one {@link encodeCursor} wrote. */
export function decodeCursor(cursor: string): PageCursor | null {
  let decoded: unknown;

  try {
    decoded = JSON.parse(Buffer.from(
      cursor,
      'base64url',
    ).toString('utf8'));
  } catch {
    return null;
  }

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
 * The query parameters of a paginated list: `limit` (1 to 100, 50 by default) and `cursor`, the
 * `next_cursor` of the page before.
 *
 * @remarks
 * A cursor that does not decode is a 422 pointing at `/cursor`, like any other invalid parameter.
 */
export const paginationQuery = {
  limit: z.coerce
    .number()
    .int()
    .min(MIN_PAGE_LIMIT)
    .max(MAX_PAGE_LIMIT)
    .default(DEFAULT_PAGE_LIMIT)
    .describe(`The most items in the page, ${MIN_PAGE_LIMIT} to ${MAX_PAGE_LIMIT}; ${DEFAULT_PAGE_LIMIT} by default.`),
  cursor: z
    .string()
    .transform((
      cursor,
      context,
    ) => {
      const position = decodeCursor(cursor);

      if (position === null) {
        context.addIssue({
          code: 'custom',
          message: 'not a cursor this API issued; use the next_cursor of the page before',
        });

        return z.NEVER;
      }

      return position;
    })
    .optional()
    .describe('Where the page starts: the `next_cursor` of the page before. The first page when left out.'),
};

/** The body of a page: the items, and the cursor of the next page, `null` on the last one. */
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
 * The `Link` header (RFC 8288) of the next page: the request's own path and query, with `cursor`
 * set to the next page's.
 *
 * @param requestUrl - The path and query of the request, as received.
 * @param nextCursor - The cursor of the next page.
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
