import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { decodeCursor, decodeEventCursor, encodeCursor, encodeEventCursor, eventPaginationQuery, nextPageLink, pageSchema, paginationQuery } from '../../../src/http/pagination.js';

const position = {
  createdAt: new Date('2026-12-07T10:00:00.123Z'),
  id: 'opt|1',
};

const querySchema = z.strictObject(paginationQuery);

describe('the cursor', () => {
  it('is base64url and decodes to the position it encodes', () => {
    const cursor = encodeCursor(position);

    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(cursor)).toEqual(position);
  });

  it.each([
    [
      'not base64url JSON',
      '!!!',
    ],
    [
      'JSON that is not a pair',
      Buffer.from('{"a":1}').toString('base64url'),
    ],
    [
      'a pair with a number',
      Buffer.from('["2026-12-07T10:00:00.000Z",1]').toString('base64url'),
    ],
    [
      'a pair with an invalid date',
      Buffer.from('["yesterday","opt_1"]').toString('base64url'),
    ],
    [
      'a pair with an empty id',
      Buffer.from('["2026-12-07T10:00:00.000Z",""]').toString('base64url'),
    ],
  ])('refuses %s', (
    _case,
    cursor,
  ) => {
    expect(decodeCursor(cursor)).toBeNull();
  });
});

describe('the event cursor', () => {
  it('is base64url and decodes to the seq it encodes', () => {
    const cursor = encodeEventCursor(7);

    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeEventCursor(cursor)).toBe(7);
  });

  it('decodes the largest seq the column holds', () => {
    expect(decodeEventCursor(encodeEventCursor(2_147_483_647))).toBe(2_147_483_647);
  });

  it.each([
    [
      'not base64url JSON',
      '!!!',
    ],
    [
      'the cursor of a list of messages',
      encodeCursor(position),
    ],
    [
      'a seq of 0',
      Buffer.from('["seq",0]').toString('base64url'),
    ],
    [
      'a fractional seq',
      Buffer.from('["seq",1.5]').toString('base64url'),
    ],
    [
      'a seq as text',
      Buffer.from('["seq","1"]').toString('base64url'),
    ],
    [
      'a seq past the PostgreSQL integer range',
      Buffer.from('["seq",2147483648]').toString('base64url'),
    ],
    [
      'a safe integer seq far past the PostgreSQL integer range',
      Buffer.from('["seq",3000000000]').toString('base64url'),
    ],
  ])('refuses %s', (
    _case,
    cursor,
  ) => {
    expect(decodeEventCursor(cursor)).toBeNull();
  });

  it('is what the event pagination query decodes, and refuses another list’s cursor at its path', () => {
    const eventQuery = z.strictObject(eventPaginationQuery);

    expect(eventQuery.parse({ cursor: encodeEventCursor(2) })).toEqual({
      limit: 50,
      cursor: 2,
    });

    expect(eventQuery.safeParse({ cursor: encodeCursor(position) }).error?.issues.map((issue) => issue.path)).toEqual([['cursor']]);
  });
});

describe('the pagination query', () => {
  it('defaults the limit to 50 and reads no cursor', () => {
    expect(querySchema.parse({})).toEqual({ limit: 50 });
  });

  it('reads the limit from its text and decodes the cursor', () => {
    expect(querySchema.parse({
      limit: '100',
      cursor: encodeCursor(position),
    })).toEqual({
      limit: 100,
      cursor: position,
    });
  });

  it.each([
    '0',
    '101',
    '2.5',
    'ten',
  ])('refuses a limit of %s', (limit) => {
    const result = querySchema.safeParse({ limit });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['limit']);
  });

  it('refuses a cursor it did not issue, at its path', () => {
    const result = querySchema.safeParse({ cursor: 'garbage' });

    expect(result.error?.issues.map((issue) => issue.path)).toEqual([['cursor']]);
  });
});

describe('nextPageLink', () => {
  it('keeps the query of the request and replaces its cursor', () => {
    expect(nextPageLink(
      '/v1/opt-outs?limit=2&channel=sms&cursor=old',
      'new',
    )).toBe('</v1/opt-outs?limit=2&channel=sms&cursor=new>; rel="next"');
  });

  it('adds the cursor to a request without a query', () => {
    expect(nextPageLink(
      '/v1/opt-outs',
      'abc',
    )).toBe('</v1/opt-outs?cursor=abc>; rel="next"');
  });
});

describe('pageSchema', () => {
  it('holds the items and a nullable next cursor, and nothing else', () => {
    const schema = pageSchema(z.strictObject({ id: z.string() }));

    expect(schema.safeParse({
      data: [{ id: 'a' }],
      nextCursor: null,
    }).success).toBe(true);

    expect(schema.safeParse({
      data: [],
      nextCursor: 'abc',
      total: 3,
    }).success).toBe(false);
  });
});
