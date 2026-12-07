import { describe, expect, it } from 'vitest';
import { camelToSnake, nonSnakeCaseKeys, snakeToCamel, toCamelCase, toJsonPointer, toSnakeCase, toWirePath } from '../../../src/http/case.js';

describe('case mapping', () => {
  it.each([
    [
      'rate_limit_per_second',
      'rateLimitPerSecond',
    ],
    [
      'id',
      'id',
    ],
    [
      'line_1',
      'line_1',
    ],
  ])('%s is %s in camelCase and back', (
    snake,
    camel,
  ) => {
    expect(snakeToCamel(snake)).toBe(camel);
    expect(camelToSnake(camel)).toBe(snake);
  });

  it('renames keys at every depth, through arrays, and leaves values alone', () => {
    const wire = {
      display_name: 'snake_value',
      items: [
        { item_count: 1 },
        'plain',
      ],
      nested: { deeper_still: null },
    };

    const camel = toCamelCase(wire);

    expect(camel).toEqual({
      displayName: 'snake_value',
      items: [
        { itemCount: 1 },
        'plain',
      ],
      nested: { deeperStill: null },
    });

    expect(toSnakeCase(camel)).toEqual(wire);
  });

  it('leaves values that are not plain objects as they are', () => {
    const date = new Date(0);

    expect(toSnakeCase({ createdAt: date })).toEqual({ created_at: date });
    expect(toCamelCase('text')).toBe('text');

    expect(toCamelCase(Object.assign(
      Object.create(null) as object,
      { a_b: 1 },
    ))).toEqual({ aB: 1 });
  });

  it('renames a query as Fastify parses it, whose prototype is an empty object without a prototype', () => {
    const dictionary = Object.create(null) as object;

    const query = Object.assign(
      Object.create(dictionary) as object,
      { created_from: '2026-12-07T10:00:00Z' },
    );

    expect(toCamelCase(query)).toEqual({ createdFrom: '2026-12-07T10:00:00Z' });

    expect(nonSnakeCaseKeys(Object.assign(
      Object.create(dictionary) as object,
      { createdFrom: '' },
    ))).toEqual([['createdFrom']]);
  });

  it('leaves an instance of a class as it is', () => {
    class Point {
      readonly x_axis = 1;
    }

    expect(toCamelCase(new Point())).toBeInstanceOf(Point);
  });

  it('finds the keys that are not snake_case, with their paths', () => {
    expect(nonSnakeCaseKeys({
      good_key: [{ badKey: 1 }],
      Name: { ignored_below: { alsoIgnored: 1 } },
    })).toEqual([
      [
        'good_key',
        0,
        'badKey',
      ],
      ['Name'],
    ]);
  });

  it('writes a path back in snake_case and as a JSON Pointer, escaping ~ and /', () => {
    expect(toWirePath([
      'itemsList',
      0,
      'itemCount',
    ])).toEqual([
      'items_list',
      0,
      'item_count',
    ]);

    expect(toJsonPointer([
      'a/b',
      'c~d',
      2,
    ])).toBe('/a~1b/c~0d/2');

    expect(toJsonPointer([])).toBe('');
  });
});
