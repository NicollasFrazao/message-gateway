import type { FastifyInstance, FastifySchemaCompiler, FastifySerializerCompiler } from 'fastify';
import type { z } from 'zod';
import { nonSnakeCaseKeys, toCamelCase, toJsonPointer, toSnakeCase, toWirePath, type PathSegment } from './case.js';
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

/** A zod issue's path, without the symbol keys JSON cannot have. */
function pathOf(issue: z.core.$ZodIssue): PathSegment[] {
  return issue.path.filter((segment): segment is PathSegment => typeof segment !== 'symbol');
}

/** The fields a zod issue is about: one per unknown key, or the one it names. */
function fieldsOf(issue: z.core.$ZodIssue): InvalidField[] {
  const path = toWirePath(pathOf(issue));

  if (issue.code === 'unrecognized_keys') {
    return issue.keys.map((key) => ({
      pointer: toJsonPointer([
        ...path,
        ...toWirePath([key]),
      ]),
      detail: UNKNOWN_PROPERTY,
    }));
  }

  return [
    {
      pointer: toJsonPointer(path),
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
 * snake_case is reported as unknown too, so `rateLimit` is never accepted for `rate_limit`.
 */
export const validatorCompiler: FastifySchemaCompiler<z.ZodType> = ({ schema }) => (data: unknown) => {
  const result = schema.safeParse(toCamelCase(data));

  const errors: InvalidField[] = [
    ...nonSnakeCaseKeys(data).map((path) => ({
      pointer: toJsonPointer(path),
      detail: UNKNOWN_PROPERTY,
    })),
    ...(result.success ? [] : result.error.issues.flatMap(fieldsOf)),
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

/**
 * Fastify's serializer compiler for zod schemas: the handler's camelCase result is checked against the
 * response schema and written in snake_case.
 *
 * @remarks
 * This is the only place output changes case. Parsing the result with the strict schema makes a field
 * the schema does not list fail the response (a 500) instead of leaking.
 */
export const serializerCompiler: FastifySerializerCompiler<z.ZodType> = ({ schema }) => {
  return (data: unknown) => JSON.stringify(toSnakeCase(schema.parse(data)));
};

/** Whether an `Accept` header lets the API answer in JSON; no header accepts anything. */
function acceptsJson(accept: string | undefined): boolean {
  if (accept === undefined) {
    return true;
  }

  return accept
    .split(',')
    .some((range) => ACCEPTABLE_MEDIA_RANGES.has((range.split(';')[0] ?? '').trim().toLowerCase()));
}

/**
 * Accepts only `application/json` bodies (415 otherwise) and only clients that accept JSON (406
 * otherwise).
 */
export function installContentNegotiation(app: FastifyInstance): void {
  app.removeAllContentTypeParsers();

  app.addContentTypeParser(
    MediaType.json,
    { parseAs: 'string' },
    app.getDefaultJsonParser(
      'error',
      'error',
    ),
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
