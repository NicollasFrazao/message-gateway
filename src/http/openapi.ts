import { STATUS_CODES } from 'node:http';
import type { FastifyInstance, FastifyRequest, FastifySchema } from 'fastify';
import { z } from 'zod';
import { camelToSnake } from './case.js';
import { conditionalResponses, type Digest } from './etag.js';
import { API_PREFIX, BEARER_SCHEME, HttpStatus, IN_FLIGHT_RETRY_AFTER_SECONDS, MediaType } from './http-constants.js';
import { problemSchema } from './problem.js';

/** The methods a route may answer. */
type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** A JSON Schema, or any other part of the OpenAPI document, as plain data. */
type JsonObject = Record<string, unknown>;

/** The name of the security scheme in the document. */
const SECURITY_SCHEME = 'apiKey';

/** Where the problem schema is in the document. */
const PROBLEM_REFERENCE = '#/components/schemas/Problem';

/** What the document says about the API itself. */
const DOCUMENT_INFO = {
  title: 'message-gateway',
  version: '1.0.0',
  description: 'Accepts messages for e-mail, SMS and push and delivers them through pluggable providers.',
  license: {
    name: 'MIT',
    identifier: 'MIT',
  },
} as const;

/** The groups of operations, each with what it holds. */
const TAGS = {
  health: 'Liveness and readiness, for orchestrators and load balancers.',
  account: 'The account the API key belongs to.',
  'opt-outs': 'Recipients an account must no longer send to, per channel.',
  messages: 'Messages submitted for delivery, and where each one is in it.',
  meta: 'About the API itself.',
} as const;

/** Every operation may answer these: the `Accept` check runs first, every caller has a request limit, and anything unexpected is a 500. */
const PROBLEMS_OF_EVERY_ROUTE: readonly number[] = [
  HttpStatus.notAcceptable,
  HttpStatus.tooManyRequests,
  HttpStatus.internalServerError,
];

/** What an operation with a body may answer on top: a body that is not JSON, or does not match its schema. */
const PROBLEMS_OF_A_BODY: readonly number[] = [
  HttpStatus.badRequest,
  HttpStatus.unsupportedMediaType,
  HttpStatus.unprocessableContent,
];

/** A request header a route reads, as the OpenAPI document lists it. */
interface RequestHeader {
  description: string;
  /** Whether a request without it is refused. */
  required: boolean;
  /** The JSON Schema of its value; a string when left out. */
  schema?: JsonObject;
}

/** The headers of the problem statuses that carry one, each with its description. */
const PROBLEM_HEADERS: Readonly<Partial<Record<number, Readonly<Record<string, string>>>>> = {
  [HttpStatus.unauthorized]: { 'WWW-Authenticate': `Always \`${BEARER_SCHEME}\`.` },
  [HttpStatus.conflict]: { 'Retry-After': `Seconds to wait before retrying; always \`${IN_FLIGHT_RETRY_AFTER_SECONDS}\`.` },
  [HttpStatus.tooManyRequests]: { 'Retry-After': 'Seconds until the request limit of the caller resets.' },
};

/** What the OpenAPI document says about a route. */
export interface RouteDocumentation {
  method: HttpMethod;
  /** In Fastify's form: `/v1/messages/:id`. */
  url: string;
  operationId: string;
  summary: string;
  tag: keyof typeof TAGS;
  /** A route under `/v1/` that needs no API key, such as the document itself. */
  isPublic?: boolean;
  /** The path parameters, in camelCase as the handler reads them; strict. */
  params?: z.ZodObject;
  /** The query parameters, in camelCase as the handler reads them; strict. */
  query?: z.ZodObject;
  /** The request body, in camelCase as the handler reads it; strict. */
  body?: z.ZodType;
  /** The body of every success status, in camelCase as the handler returns it; none when left out, as for a 204. */
  result?: z.ZodType;
  /** Each success status, with its description. */
  statuses: Readonly<Partial<Record<number, string>>>;
  /** The headers a success response may carry, each with its description, such as `Link` on a page. */
  headers?: Readonly<Record<string, string>>;
  /** The request headers the route reads, by name, such as `Idempotency-Key`; `If-None-Match` is added for a conditional route. */
  requestHeaders?: Readonly<Record<string, RequestHeader>>;
  /**
   * Whether a 200 carries a weak `ETag` and the route answers 304 to an `If-None-Match` that holds it.
   *
   * @see {@link conditionalResponses}
   */
  isConditional?: boolean;
  /** The problem statuses particular to this route, beyond those every route or every body may answer. */
  problems?: readonly number[];
}

/** What a handler answers: a status listed in its route's `statuses`, the body, and any headers. */
interface RouteResult<Result extends z.ZodType> {
  status: number;
  /** `undefined` for a route without a `result`. */
  body: z.input<Result>;
  headers?: Readonly<Record<string, string>>;
}

/** What a handler receives: the request, and its validated parts in camelCase. */
interface RouteInput<Body extends z.ZodType, Params extends z.ZodType, Query extends z.ZodType> {
  request: FastifyRequest;
  body: z.output<Body>;
  params: z.output<Params>;
  query: z.output<Query>;
}

/** A route: its documentation and its handler, which receives the validated input in camelCase. */
export interface RouteSpec<
  Body extends z.ZodType,
  Result extends z.ZodType,
  Params extends z.ZodObject = z.ZodObject,
  Query extends z.ZodObject = z.ZodObject,
> extends RouteDocumentation {
  params?: Params;
  query?: Query;
  body?: Body;
  result?: Result;
  handler: (input: RouteInput<Body, Params, Query>) => Promise<RouteResult<Result>>;
}

/** The OpenAPI parameters an object schema lists, `in` the path or the query, with their names in snake_case. */
function parametersOf(
  schema: z.ZodObject | undefined,
  location: 'path' | 'query',
): JsonObject[] {
  if (schema === undefined) {
    return [];
  }

  const jsonSchema = wireSchema(
    schema,
    'input',
  );

  const properties = isJsonObject(jsonSchema.properties) ? jsonSchema.properties : {};
  const required = new Set(Array.isArray(jsonSchema.required) ? jsonSchema.required : []);

  return Object.entries(properties).map(([
    name,
    property,
  ]) => {
    const {
      description,
      ...propertySchema
    } = isJsonObject(property) ? property : {};

    return {
      name,
      in: location,
      required: location === 'path' || required.has(name),
      ...(typeof description === 'string' ? { description } : {}),
      schema: propertySchema,
    };
  });
}

/** `/v1/messages/:id` as OpenAPI writes it: `/v1/messages/{id}`. */
function openApiPath(url: string): string {
  return url.replaceAll(
    /:(\w+)/gu,
    '{$1}',
  );
}

/** A regular expression that matches the concrete paths of a route URL. */
function pathPattern(url: string): RegExp {
  const segments = url.split('/').map((segment) => (segment.startsWith(':') ? '[^/]+' : segment.replaceAll(
    /[.*+?^${}()|[\]\\]/gu,
    String.raw`\$&`,
  )));

  return new RegExp(
    `^${segments.join('/')}$`,
    'u',
  );
}

/** Whether `node` is a JSON object, as opposed to an array, a primitive or `null`. */
function isJsonObject(node: unknown): node is JsonObject {
  return typeof node === 'object'
    && node !== null
    && !Array.isArray(node);
}

/** The value of one keyword of a JSON Schema, with the property names it lists in snake_case. */
function snakeCaseKeyword(
  keyword: string,
  value: unknown,
): unknown {
  if (
    keyword === 'properties'
    && isJsonObject(value)
  ) {
    return Object.fromEntries(Object.entries(value).map(([
      name,
      schema,
    ]) => [
      camelToSnake(name),
      snakeCaseProperties(schema),
    ]));
  }

  if (
    keyword === 'required'
    && Array.isArray(value)
  ) {
    return value.map((name: unknown) => (typeof name === 'string' ? camelToSnake(name) : name));
  }

  return snakeCaseProperties(value);
}

/** Renames the properties a JSON Schema lists to snake_case, at every depth. */
function snakeCaseProperties(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map((item: unknown) => snakeCaseProperties(item));
  }

  if (!isJsonObject(node)) {
    return node;
  }

  return Object.fromEntries(Object.entries(node).map(([
    keyword,
    value,
  ]) => [
    keyword,
    snakeCaseKeyword(
      keyword,
      value,
    ),
  ]));
}

/** The JSON Schema of a zod schema, with its properties in snake_case as on the wire. */
function wireSchema(
  schema: z.ZodType,
  io: 'input' | 'output',
): JsonObject {
  const jsonSchema: JsonObject = z.toJSONSchema(
    schema,
    {
      target: 'draft-2020-12',
      io,
    },
  );

  // The document declares the dialect once; a `$schema` inside it would only repeat it.
  delete jsonSchema.$schema;

  return snakeCaseProperties(jsonSchema) as JsonObject;
}

/** The OpenAPI headers object of a map of header names to descriptions, every value a string. */
function headersObject(headers: Readonly<Record<string, string>>): JsonObject {
  return Object.fromEntries(Object.entries(headers).map(([
    name,
    description,
  ]) => [
    name,
    {
      description,
      schema: { type: 'string' },
    },
  ]));
}

/** The response of a problem status, pointing at the shared problem schema. */
function problemResponse(status: number): JsonObject {
  const headers = PROBLEM_HEADERS[status];

  return {
    description: STATUS_CODES[status] ?? 'Error',
    ...(headers === undefined ? {} : { headers: headersObject(headers) }),
    content: { [MediaType.problem]: { schema: { $ref: PROBLEM_REFERENCE } } },
  };
}

/** The header parameters of a route: those it lists, and `If-None-Match` when it is conditional. */
function headerParameters(route: RouteDocumentation): JsonObject[] {
  const requestHeaders: Record<string, RequestHeader> = {
    ...route.requestHeaders,
    ...(route.isConditional === true
      ? {
          'If-None-Match': {
            description: 'The `ETag` of a representation the client holds; a 304 with no body answers when it is still current.',
            required: false,
          },
        }
      : {}),
  };

  return Object.entries(requestHeaders).map(([
    name,
    header,
  ]) => ({
    name,
    in: 'header',
    required: header.required,
    description: header.description,
    schema: header.schema ?? { type: 'string' },
  }));
}

/**
 * The routes of the API, kept so the OpenAPI 3.1 document, the authentication hook and the 405
 * answers all read the same list.
 */
export class RouteRegistry {
  readonly #routes: RouteDocumentation[] = [];

  readonly #digest: Digest;

  /** @param digest - The hash the `ETag` of a conditional route is made from. */
  constructor(digest: Digest) {
    this.#digest = digest;
  }

  /** Registers a route with Fastify and documents it. */
  add<Body extends z.ZodType, Result extends z.ZodType, Params extends z.ZodObject, Query extends z.ZodObject>(
    app: FastifyInstance,
    spec: RouteSpec<Body, Result, Params, Query>,
  ): void {
    this.describe(spec);

    const { result } = spec;

    const schema: FastifySchema = {
      ...(spec.params === undefined ? {} : { params: spec.params }),
      ...(spec.query === undefined ? {} : { querystring: spec.query }),
      ...(spec.body === undefined ? {} : { body: spec.body }),
      ...(result === undefined
        ? {}
        : {
            response: Object.fromEntries(Object.keys(spec.statuses).map((status) => [
              status,
              result,
            ])),
          }),
    };

    app.route({
      method: spec.method,
      url: spec.url,
      schema,
      ...(spec.isConditional === true ? { onSend: conditionalResponses(this.#digest) } : {}),
      handler: async (
        request,
        reply,
      ) => {
        const answer = await spec.handler({
          request,
          body: request.body as z.output<Body>,
          params: request.params as z.output<Params>,
          query: request.query as z.output<Query>,
        });

        return reply.code(answer.status).headers(answer.headers ?? {}).send(answer.body);
      },
    });
  }

  /** Documents a route registered with Fastify by other means, such as one that sends a prepared body. */
  describe(route: RouteDocumentation): void {
    this.#routes.push(route);
  }

  /** Whether the route at `url` (in Fastify's form) is reachable without an API key. */
  isPublic(url: string): boolean {
    return this.#routes.some((route) => route.url === url && route.isPublic === true);
  }

  /** The methods some route answers on for a concrete path, `HEAD` included where `GET` is. */
  allowedMethods(path: string): string[] {
    const methods = this.#routes
      .filter((route) => pathPattern(route.url).test(path))
      .flatMap((route) => (route.method === 'GET'
        ? [
            'GET',
            'HEAD',
          ]
        : [route.method]));

    return [...new Set(methods)];
  }

  /** The OpenAPI 3.1 document of every route, with the problem schema and the security scheme. */
  document(): JsonObject {
    const paths: Record<string, Record<string, JsonObject>> = {};

    for (const route of this.#routes) {
      const path = openApiPath(route.url);

      paths[path] = {
        ...paths[path],
        [route.method.toLowerCase()]: this.#operation(route),
      };
    }

    return {
      openapi: '3.1.0',
      info: DOCUMENT_INFO,
      servers: [{ url: '/' }],
      tags: [...new Set(this.#routes.map((route) => route.tag))].map((name) => ({
        name,
        description: TAGS[name],
      })),
      paths,
      components: {
        schemas: {
          Problem: wireSchema(
            problemSchema,
            'output',
          ),
        },
        securitySchemes: {
          [SECURITY_SCHEME]: {
            type: 'http',
            scheme: 'bearer',
            description: 'An API key of the account, as `Authorization: Bearer mgw_...`.',
          },
        },
      },
    };
  }

  #parameters(route: RouteDocumentation): JsonObject {
    const parameters = [
      ...parametersOf(
        route.params,
        'path',
      ),
      ...parametersOf(
        route.query,
        'query',
      ),
      ...headerParameters(route),
    ];

    return parameters.length === 0 ? {} : { parameters };
  }

  #operation(route: RouteDocumentation): JsonObject {
    const isAuthenticated = route.url.startsWith(API_PREFIX) && route.isPublic !== true;

    const problems = new Set([
      ...PROBLEMS_OF_EVERY_ROUTE,
      ...(isAuthenticated ? [HttpStatus.unauthorized] : []),
      ...(route.body === undefined ? [] : PROBLEMS_OF_A_BODY),
      ...(route.query === undefined ? [] : [HttpStatus.unprocessableContent]),
      ...route.problems ?? [],
    ]);

    const responses: Record<string, JsonObject> = {};

    const headers = headersObject({
      ...route.headers,
      ...(route.isConditional === true ? { ETag: 'The weak entity tag of the body, to send back as `If-None-Match`.' } : {}),
    });

    const { result } = route;

    for (const [
      status,
      description,
    ] of Object.entries(route.statuses)) {
      responses[status] = {
        description,
        ...(Object.keys(headers).length === 0 ? {} : { headers }),
        ...(result === undefined
          ? {}
          : {
              content: {
                [MediaType.json]: {
                  schema: wireSchema(
                    result,
                    'output',
                  ),
                },
              },
            }),
      };
    }

    if (route.isConditional === true) {
      responses[String(HttpStatus.notModified)] = {
        description: 'The representation the `If-None-Match` names is still current; no body.',
        headers: { ETag: headers.ETag },
      };
    }

    for (const status of [...problems].sort((
      left,
      right,
    ) => left - right)) {
      responses[String(status)] = problemResponse(status);
    }

    return {
      operationId: route.operationId,
      summary: route.summary,
      tags: [route.tag],
      security: isAuthenticated ? [{ [SECURITY_SCHEME]: [] }] : [],
      ...this.#parameters(route),
      ...(route.body === undefined
        ? {}
        : {
            requestBody: {
              required: true,
              content: {
                [MediaType.json]: {
                  schema: wireSchema(
                    route.body,
                    'input',
                  ),
                },
              },
            },
          }),
      responses,
    };
  }
}
