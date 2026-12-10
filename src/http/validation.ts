import type { FastifyInstance, FastifyRequest, FastifySchemaCompiler, FastifySerializerCompiler } from 'fastify';
import type { z } from 'zod';
import { nonSnakeCaseKeys, toCamelCase, toJsonPointer, toSnakeCase, toWirePath, type FreeFormMaps, type PathSegment } from './case.js';
import { freeFormMapsOf } from './free-form.js';
import { HttpHeader, HttpStatus, MediaType } from './http-constants.js';
import { HttpProblem, type InvalidField } from './problem.js';

/** What the client is told about a property no schema knows. */
const UNKNOWN_PROPERTY = 'unknown property';

/** The media ranges of `Accept` the API can satisfy: it only ever answers JSON. */
const ACCEPTABLE_MEDIA_RANGES = new Set<string>([
  MediaType.json,
  MediaType.problem,
  'application/*',
  '*/*',
]);

/** The body of each request with a JSON body, as the client sent it, before it was parsed. */
const rawBodies = new WeakMap<FastifyRequest, string>();

/**
 * Returns the body of a request exactly as the client sent it, or `undefined` for a request without
 * a JSON body.
 *
 * @remarks
 * For a signature over the bytes sent, such as a provider callback's: parsing and writing the body
 * back would not give them again.
 */
export function rawBodyOf(request: FastifyRequest): string | undefined {
  return rawBodies.get(request);
}

/** Returns a zod issue's path, without the symbol keys JSON cannot have. */
function pathOf(issue: z.core.$ZodIssue): PathSegment[] {
  return issue.path.filter((segment): segment is PathSegment => typeof segment !== 'symbol');
}

/** Lists the fields a zod issue is about: one per unknown key, or the one it names. */
function fieldsOf(
  issue: z.core.$ZodIssue,
  maps: FreeFormMaps | undefined,
): InvalidField[] {
  const path = pathOf(issue);

  if (issue.code === 'unrecognized_keys') {
    return issue.keys.map((key) => ({
      pointer: toJsonPointer(toWirePath(
        [
          ...path,
          key,
        ],
        maps,
      )),
      detail: UNKNOWN_PROPERTY,
    }));
  }

  return [
    {
      pointer: toJsonPointer(toWirePath(
        path,
        maps,
      )),
      detail: issue.message,
    },
  ];
}

/**
 * Fastify's validator compiler for zod schemas: body, query and path parameters arrive in snake_case
 * and reach the handler in camelCase, validated.
 *
 * @remarks
 * This is the only place input changes case. The schemas are written in camelCase and are strict, so
 * an unknown property is a 422 with its JSON Pointer, written as the client sent it. A key that is not
 * snake_case is reported as unknown too, so `rateLimit` is never accepted for `rate_limit`. The keys
 * of a free-form map (see `freeFormMap`) are left as the client wrote them.
 */
export const validatorCompiler: FastifySchemaCompiler<z.ZodType> = ({ schema }) => {
  const maps = freeFormMapsOf(schema);

  return (data: unknown) => {
    const result = schema.safeParse(toCamelCase(
      data,
      maps,
    ));

    const errors: InvalidField[] = [
      ...nonSnakeCaseKeys(
        data,
        maps,
      ).map((path) => ({
        pointer: toJsonPointer(path),
        detail: UNKNOWN_PROPERTY,
      })),
      ...(result.success
        ? []
        : result.error.issues.flatMap((issue) => fieldsOf(
            issue,
            maps,
          ))),
    ];

    if (
      !result.success
      || errors.length > 0
    ) {
      return {
        error: new HttpProblem({
          status: HttpStatus.unprocessableContent,
          code: 'validation_failed',
          detail: 'the request does not match its schema; see errors',
          errors: errors.toSorted((
            left,
            right,
          ) => left.pointer.localeCompare(right.pointer)),
        }),
      };
    }

    return { value: result.data };
  };
};

/**
 * Builds the function that writes a handler's camelCase result for `schema`: checked against it and written
 * in snake_case, but for the keys of its free-form maps.
 *
 * @remarks
 * This is the only place output changes case. Parsing the result with the strict schema makes a field
 * the schema does not list fail the response (a 500) instead of leaking. A route that sends a
 * prepared body serializes it with this function too, so its bytes are what the serializer would
 * have written.
 */
export function serializerFor(schema: z.ZodType): (data: unknown) => string {
  const maps = freeFormMapsOf(schema);

  return (data) => JSON.stringify(toSnakeCase(
    schema.parse(data),
    maps,
  ));
}

/** Fastify's serializer compiler for zod schemas; see {@link serializerFor}. */
export const serializerCompiler: FastifySerializerCompiler<z.ZodType> = ({ schema }) => serializerFor(schema);

/** Tells whether an `Accept` header lets the API answer in JSON; no header accepts anything. */
function acceptsJson(accept: string | undefined): boolean {
  if (accept === undefined) {
    return true;
  }

  return accept
    .split(',')
    .some((range) => ACCEPTABLE_MEDIA_RANGES.has((range.split(';')[0] ?? '').trim().toLowerCase()));
}

/** The media types a request body may have: JSON, and JSON Merge Patch (RFC 7396) for the routes that list it. */
const BODY_MEDIA_TYPES: readonly string[] = [
  MediaType.json,
  MediaType.mergePatch,
];

/** Returns the media type of a `Content-Type` header without its parameters, in lower case; `undefined` when absent. */
function mediaTypeOf(contentType: string | undefined): string | undefined {
  return contentType?.split(';')[0]?.trim().toLowerCase();
}

/**
 * Builds a hook that refuses with a 415 a request whose body has a media type the route does not list,
 * such as JSON sent to a route that takes Merge Patch only.
 *
 * @remarks
 * Every body media type is parsed for every route, as Fastify keeps one parser per media type; this
 * is what keeps a route to the types its documentation lists. A request without `Content-Type` has no
 * body and passes, to be refused by the body's schema.
 *
 * @param mediaTypes - The media types the route accepts, such as `application/merge-patch+json`.
 */
export function bodyMediaTypeCheck(mediaTypes: readonly string[]): (request: FastifyRequest) => Promise<void> {
  return async (request) => {
    const mediaType = mediaTypeOf(request.headers[HttpHeader.contentType]);

    if (
      mediaType === undefined
      || mediaTypes.includes(mediaType)
    ) {
      return Promise.resolve();
    }

    return Promise.reject(new HttpProblem({
      status: HttpStatus.unsupportedMediaType,
      code: 'unsupported_media_type',
      detail: `this route takes ${mediaTypes.join(' or ')} bodies, not ${mediaType}`,
    }));
  };
}

/**
 * Accepts only `application/json` and `application/merge-patch+json` bodies (415 otherwise) and only
 * clients that accept JSON (406 otherwise), and keeps each body as it was sent (see {@link rawBodyOf}).
 *
 * @remarks
 * Both media types share one parser, so a Merge Patch body is parsed, limited and kept exactly as a
 * JSON one; which route takes which type is checked by {@link bodyMediaTypeCheck}.
 */
export function installContentNegotiation(app: FastifyInstance): void {
  app.removeAllContentTypeParsers();

  const parseJson = app.getDefaultJsonParser(
    'error',
    'error',
  );

  app.addContentTypeParser(
    [...BODY_MEDIA_TYPES],
    { parseAs: 'string' },
    (
      request,
      body,
      done,
    ) => {
      rawBodies.set(
        request,
        body as string,
      );

      // The default parser is synchronous: it answers through `done`, and its result carries nothing.
      void parseJson(
        request,
        body as string,
        done,
      );
    },
  );

  app.addHook(
    'onRequest',
    async (request) => {
      if (acceptsJson(request.headers[HttpHeader.accept])) {
        return Promise.resolve();
      }

      return Promise.reject(new HttpProblem({
        status: HttpStatus.notAcceptable,
        code: 'not_acceptable',
        detail: `the API answers ${MediaType.json} and ${MediaType.problem} only`,
      }));
    },
  );
}
