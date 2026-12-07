import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { nonSnakeCaseKeys, toCamelCase, toSnakeCase, toWirePath, type FreeFormMaps } from '../../../src/http/case.js';
import { freeFormMap, freeFormMapsOf } from '../../../src/http/free-form.js';

const stringMap = () => freeFormMap(z.record(
  z.string(),
  z.string(),
));

/** A place that is a free-form map. */
const MAP: FreeFormMaps = {
  isMap: true,
  below: {},
};

/** A place with `below` further down. */
function at(below: Record<string, FreeFormMaps>): FreeFormMaps {
  return {
    isMap: false,
    below,
  };
}

describe('freeFormMapsOf', () => {
  it('finds the maps through objects, wrappers, arrays and unions', () => {
    const schema = z.strictObject({
      metadata: stringMap().optional(),
      content: z.union([
        z.strictObject({ text: z.string() }),
        z.strictObject({ data: stringMap().nullable() }),
        z.strictObject({ data: z.string() }),
      ]),
      items: z.array(z.strictObject({ labels: stringMap().default({}) })),
      plain: z.strictObject({ name: z.string() }),
    });

    expect(freeFormMapsOf(schema)).toEqual(at({
      metadata: MAP,
      content: at({ data: MAP }),
      items: at({ '[]': at({ labels: MAP }) }),
    }));
  });

  it('finds the maps of each option of a discriminated union', () => {
    const schema = z.discriminatedUnion(
      'kind',
      [
        z.strictObject({
          kind: z.literal('a'),
          extra: stringMap(),
        }),
        z.strictObject({
          kind: z.literal('b'),
          extra: z.strictObject({ deeper: stringMap() }),
        }),
      ],
    );

    // A map in one option is a map in the union, whatever the other option holds below it.
    expect(freeFormMapsOf(schema)).toEqual(at({
      extra: {
        isMap: true,
        below: { deeper: MAP },
      },
    }));
  });

  it('finds nothing in a schema without a marked map', () => {
    expect(freeFormMapsOf(z.strictObject({
      tags: z.record(
        z.string(),
        z.string(),
      ),
    }))).toBeUndefined();
  });
});

describe('the case mapping around free-form maps', () => {
  const maps = at({
    metadata: MAP,
    items: at({ '[]': at({ labelSet: MAP }) }),
  });

  it('renames every key but those of the maps, both ways', () => {
    const wire = {
      order_id: 'o-1',
      metadata: {
        customerRef: 'c',
        snake_key: 's',
      },
      items: [
        {
          item_count: 1,
          label_set: { someLabel: 'x' },
        },
      ],
    };

    const camel = {
      orderId: 'o-1',
      metadata: {
        customerRef: 'c',
        snake_key: 's',
      },
      items: [
        {
          itemCount: 1,
          labelSet: { someLabel: 'x' },
        },
      ],
    };

    expect(toCamelCase(
      wire,
      maps,
    )).toEqual(camel);

    expect(toSnakeCase(
      camel,
      maps,
    )).toEqual(wire);
  });

  it('reports a camelCase key outside the maps only', () => {
    expect(nonSnakeCaseKeys(
      {
        orderId: 'o-1',
        metadata: { customerRef: 'c' },
        items: [{ label_set: { someLabel: 'x' } }],
      },
      maps,
    )).toEqual([['orderId']]);
  });

  it('writes a path into a map with the map’s keys as they are', () => {
    expect(toWirePath(
      [
        'metadata',
        'customerRef',
      ],
      maps,
    )).toEqual([
      'metadata',
      'customerRef',
    ]);

    expect(toWirePath(
      [
        'items',
        0,
        'labelSet',
        'someLabel',
      ],
      maps,
    )).toEqual([
      'items',
      0,
      'label_set',
      'someLabel',
    ]);
  });
});
