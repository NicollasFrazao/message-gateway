import { z } from 'zod';
import { EVERY_ITEM, type FreeFormMaps } from './case.js';

/** The schemas marked with {@link freeFormMap}. */
const FREE_FORM_MAPS = new WeakSet<z.core.$ZodType>();

/**
 * Marks a schema as a free-form map, such as a message's metadata: its keys are the client's data, so
 * the snake_case mapping leaves them as they are, in the request and in the response.
 *
 * @remarks
 * zod returns a new schema from `.describe()` and `.meta()`, so mark the schema last; `.optional()`
 * and `.nullable()` wrap it and keep the mark visible.
 */
export function freeFormMap<Schema extends z.core.$ZodType>(schema: Schema): Schema {
  FREE_FORM_MAPS.add(schema);

  return schema;
}

/** The tree of a place that is a free-form map itself. */
const A_MAP: FreeFormMaps = {
  isMap: true,
  below: {},
};

/** Merges both trees into one: a free-form map in either is one in the result. */
function merge(
  left: FreeFormMaps | undefined,
  right: FreeFormMaps | undefined,
): FreeFormMaps | undefined {
  if (
    left === undefined
    || right === undefined
  ) {
    return left ?? right;
  }

  const below: Record<string, FreeFormMaps | undefined> = { ...left.below };

  for (const [
    segment,
    maps,
  ] of Object.entries(right.below)) {
    below[segment] = merge(
      below[segment],
      maps,
    );
  }

  return {
    isMap: left.isMap || right.isMap,
    below,
  };
}

/** `maps` one level down, under `segment`. */
function under(
  segment: string,
  maps: FreeFormMaps | undefined,
): FreeFormMaps | undefined {
  return maps === undefined
    ? undefined
    : {
        isMap: false,
        below: { [segment]: maps },
      };
}

/** Merges the free-form maps of several schemas at the same place, such as the options of a union. */
function mergeAll(
  entries: readonly (readonly [string | null, z.core.$ZodType])[],
): FreeFormMaps | undefined {
  let merged: FreeFormMaps | undefined;

  for (const [
    segment,
    schema,
  ] of entries) {
    const maps = freeFormMapsOf(schema);

    merged = merge(
      merged,
      segment === null
        ? maps
        : under(
            segment,
            maps,
          ),
    );
  }

  return merged;
}

/**
 * Finds where a schema's free-form maps are, by camelCase property names; `undefined` when it has none.
 *
 * @remarks
 * It looks through objects, arrays, unions (discriminated ones included) and the optional, nullable
 * and default wrappers, which is every shape a request or response schema of this API uses.
 */
export function freeFormMapsOf(schema: z.core.$ZodType): FreeFormMaps | undefined {
  if (FREE_FORM_MAPS.has(schema)) {
    return A_MAP;
  }

  if (
    schema instanceof z.ZodOptional
    || schema instanceof z.ZodNullable
    || schema instanceof z.ZodDefault
  ) {
    return freeFormMapsOf(schema.unwrap());
  }

  if (schema instanceof z.ZodArray) {
    return under(
      EVERY_ITEM,
      freeFormMapsOf(schema.element),
    );
  }

  if (schema instanceof z.ZodObject) {
    return mergeAll(Object.entries(schema.shape));
  }

  if (schema instanceof z.ZodUnion) {
    return mergeAll(schema.options.map((option) => [
      null,
      option,
    ] as const));
  }

  return undefined;
}
