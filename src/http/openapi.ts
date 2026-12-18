import { STATUS_CODES } from 'node:http';
import type { FastifyInstance, FastifyRequest, FastifySchema } from 'fastify';
import { z } from 'zod';
import { isBackpressuredRoute } from './backpressure.js';
import { camelToSnake } from './case.js';
import { conditionalResponses, strongConditionalResponses, type Digest } from './etag.js';
import {
  API_PREFIX,
  BEARER_SCHEME,
  HttpStatus,
  IN_FLIGHT_RETRY_AFTER_SECONDS,
  MediaType,
  QUEUE_LAGGING_RETRY_AFTER_SECONDS,
  RATE_LIMITER_UNAVAILABLE_RETRY_AFTER_SECONDS,
} from './http-constants.js';
import { problemSchema } from './problem.js';
import { bodyMediaTypeCheck } from './validation.js';

/** The methods a route may answer. */
type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** A media type a request body may have. */
type BodyMediaType = typeof MediaType.json | typeof MediaType.mergePatch;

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
  providers: 'Status callbacks from the delivery providers, signed with each provider\'s secret.',
  webhooks: 'Endpoints an account registers to be told, in signed requests, when its messages change status.',
  meta: 'About the API itself.',
} as const;

/** Every operation may answer these: the `Accept` check runs first, and anything unexpected is a 500. */
const PROBLEMS_OF_EVERY_ROUTE: readonly number[] = [
  HttpStatus.notAcceptable,
  HttpStatus.internalServerError,
];

/** What an operation with a body may answer on top: a body that is not JSON, or does not match its schema. */
const PROBLEMS_OF_A_BODY: readonly number[] = [
  HttpStatus.badRequest,
  HttpStatus.unsupportedMediaType,
  HttpStatus.unprocessableContent,
];

/**
 * What an authenticated operation may answer on top: over a rate limit, or the limiter down while
 * failing closed; a submission also answers 503 while the outbox lags.
 */
const PROBLEMS_OF_AN_AUTHENTICATED_ROUTE: readonly number[] = [
  HttpStatus.tooManyRequests,
  HttpStatus.serviceUnavailable,
];

/**
 * The statuses of an authenticated operation that never carry the `RateLimit` headers: those answered
 * before the account is known, and the 503 of a limiter that did not answer.
 */
const STATUSES_WITHOUT_RATE_LIMIT_HEADERS: ReadonlySet<number> = new Set([
  HttpStatus.unauthorized,
  HttpStatus.notAcceptable,
  HttpStatus.serviceUnavailable,
]);

/** What a route that requires `If-Match` may answer on top: a header that names another version, or none. */
const PROBLEMS_OF_AN_IF_MATCH: readonly number[] = [
  HttpStatus.preconditionFailed,
  HttpStatus.preconditionRequired,
];

/** The headers that tell an account where its rate limit stands, on every response to an authenticated request. */
export const RATE_LIMIT_HEADERS: Readonly<Record<string, string>> = {
  'RateLimit-Policy': 'The account\'s policy: `"default";q=<burst>;w=1`, its burst of requests a second. Absent while the rate limiter is unavailable.',
  RateLimit: 'Where the account stands: `"default";r=<remaining>;t=<seconds until the bucket is full>`. Absent while the rate limiter is unavailable.',
};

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
  [HttpStatus.tooManyRequests]: { 'Retry-After': 'Seconds to wait until a request of the same cost could pass, from the address\'s or the account\'s bucket.' },
};

/** The headers of the problem statuses particular to an authenticated route, each with its description. */
const AUTHENTICATED_PROBLEM_HEADERS: Readonly<Partial<Record<number, Readonly<Record<string, string>>>>> = {
  [HttpStatus.serviceUnavailable]: { 'Retry-After': `Seconds to wait before retrying; always \`${RATE_LIMITER_UNAVAILABLE_RETRY_AFTER_SECONDS}\`.` },
};

/**
 * The headers of the 503 of a submission, which also answers it, after the account was counted, while
 * the outbox lags.
 */
const BACKPRESSURED_SERVICE_UNAVAILABLE_HEADERS: Readonly<Record<string, string>> = {
  'Retry-After': `Seconds to wait before retrying: \`${RATE_LIMITER_UNAVAILABLE_RETRY_AFTER_SECONDS}\` while the rate limiter is unavailable, \`${QUEUE_LAGGING_RETRY_AFTER_SECONDS}\` while delivery lags behind (\`queue_lagging\`).`,
  'RateLimit-Policy': `${RATE_LIMIT_HEADERS['RateLimit-Policy'] ?? ''} Present on \`queue_lagging\` only.`,
  RateLimit: `${RATE_LIMIT_HEADERS.RateLimit ?? ''} Present on \`queue_lagging\` only.`,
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
  /**
   * Whether a 200 or a 201 carries the strong `ETag` of the resource's version, which the handler sets
   * (see `strongEtag`); a `GET` also answers 304 to an `If-None-Match` that holds it.
   *
   * @see {@link strongConditionalResponses}
   */
  strongEtag?: boolean;
  /**
   * Whether the route is a write that requires `If-Match`, which the handler reads with
   * `expectedVersionsOf`: 428 without it, 412 when it names another version.
   */
  requiresIfMatch?: boolean;
  /** The media types the body may have; only `application/json` when left out. Any other is a 415. */
  bodyMediaTypes?: readonly BodyMediaType[];
  /** The problem statuses particular to this route, beyond those every route or every body may answer. */
  problems?: readonly number[];
  /**
   * The headers of a problem status of this route, each with its description, in place of those the
   * status carries elsewhere; `{}` documents none, as for a 401 that is not about an API key.
   */
  problemHeaders?: Readonly<Partial<Record<number, Readonly<Record<string, string>>>>>;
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
  /**
   * Runs before the body, the query and the path parameters are validated, such as to check a
   * signature so that a forged request is a 401 before it can be a 422.
   *
   * @throws Whatever refuses the request: an `ApplicationError` or an `HttpProblem`.
   */
  preValidation?: (request: FastifyRequest) => Promise<void>;
  handler: (input: RouteInput<Body, Params, Query>) => Promise<RouteResult<Result>>;
}

/** Lists the OpenAPI parameters an object schema lists, `in` the path or the query, with their names in snake_case. */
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

/** Rewrites a route URL as OpenAPI writes it: `/v1/messages/:id` to `/v1/messages/{id}`. */
function openApiPath(url: string): string {
  return url.replaceAll(
    /:(\w+)/gu,
    '{$1}',
  );
}

/** Builds a regular expression that matches the concrete paths of a route URL. */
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

/** Tells whether `node` is a JSON object, as opposed to an array, a primitive or `null`. */
function isJsonObject(node: unknown): node is JsonObject {
  return typeof node === 'object'
    && node !== null
    && !Array.isArray(node);
}

/** Returns the value of one keyword of a JSON Schema, with the property names it lists in snake_case. */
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

/** Builds the JSON Schema of a zod schema, with its properties in snake_case as on the wire. */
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

/** Builds the OpenAPI headers object of a map of header names to descriptions, every value a string. */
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

/** What decides the headers of an operation's problem responses. */
interface ProblemContext {
  /** The route's own headers of some problem statuses, which replace the usual ones. */
  overrides: Readonly<Partial<Record<number, Readonly<Record<string, string>>>>>;
  /** Whether the operation needs an API key, so its problems may carry the rate limit headers. */
  isAuthenticated: boolean;
  /** Whether the operation is a submission, refused with a 503 while the outbox lags. */
  isBackpressured: boolean;
}

/** Lists the headers a problem status carries in an operation. */
function problemHeaders(
  status: number,
  context: ProblemContext,
): Record<string, string> {
  const override = context.overrides[status];

  if (override !== undefined) {
    return { ...override };
  }

  if (
    context.isBackpressured
    && status === HttpStatus.serviceUnavailable
  ) {
    return { ...BACKPRESSURED_SERVICE_UNAVAILABLE_HEADERS };
  }

  return {
    ...PROBLEM_HEADERS[status],
    ...(context.isAuthenticated ? AUTHENTICATED_PROBLEM_HEADERS[status] : {}),
    ...(context.isAuthenticated && !STATUSES_WITHOUT_RATE_LIMIT_HEADERS.has(status) ? RATE_LIMIT_HEADERS : {}),
  };
}

/**
 * Builds the response of a problem status, pointing at the shared problem schema.
 *
 * @param status - The HTTP status the operation answers with, such as 404.
 * @param context - What the operation is, which decides the headers.
 */
function problemResponse(
  status: number,
  context: ProblemContext,
): JsonObject {
  const headers = problemHeaders(
    status,
    context,
  );

  return {
    description: STATUS_CODES[status] ?? 'Error',
    ...(Object.keys(headers).length === 0 ? {} : { headers: headersObject(headers) }),
    content: { [MediaType.problem]: { schema: { $ref: PROBLEM_REFERENCE } } },
  };
}

/** Lists the problem statuses an operation may answer, in ascending order. */
function problemStatuses(
  route: RouteDocumentation,
  isAuthenticated: boolean,
): number[] {
  const problems = new Set([
    ...PROBLEMS_OF_EVERY_ROUTE,
    ...(isAuthenticated
      ? [
          HttpStatus.unauthorized,
          ...PROBLEMS_OF_AN_AUTHENTICATED_ROUTE,
        ]
      : []),
    ...(route.body === undefined ? [] : PROBLEMS_OF_A_BODY),
    ...(route.query === undefined ? [] : [HttpStatus.unprocessableContent]),
    ...(route.requiresIfMatch === true ? PROBLEMS_OF_AN_IF_MATCH : []),
    ...route.problems ?? [],
  ]);

  return [...problems].sort((
    left,
    right,
  ) => left - right);
}

/** Tells whether a route answers 304 to an `If-None-Match` that holds its current `ETag`. */
function answersNotModified(route: RouteDocumentation): boolean {
  return route.isConditional === true
    || (
      route.strongEtag === true
      && route.method === 'GET'
    );
}

/** Lists the media types a route's body may have. */
function bodyMediaTypesOf(route: Pick<RouteDocumentation, 'bodyMediaTypes'>): readonly BodyMediaType[] {
  return route.bodyMediaTypes ?? [MediaType.json];
}

/**
 * Lists the header parameters of a route: those it lists, `If-None-Match` when it answers 304, and
 * `If-Match` when it requires it.
 */
function headerParameters(route: RouteDocumentation): JsonObject[] {
  const requestHeaders: Record<string, RequestHeader> = {
    ...route.requestHeaders,
    ...(answersNotModified(route)
      ? {
          'If-None-Match': {
            description: 'The `ETag` of a representation the client holds; a 304 with no body answers when it is still current.',
            required: false,
          },
        }
      : {}),
    ...(route.requiresIfMatch === true
      ? {
          'If-Match': {
            description: 'The strong `ETag` of the version the change is based on, or `*` for any; 428 without it, 412 when the resource has another version. Weak tags never match.',
            required: true,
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

/** Builds the request body of an operation, its schema under each media type the route takes; none without a body. */
function requestBodyOf(route: RouteDocumentation): JsonObject {
  if (route.body === undefined) {
    return {};
  }

  const schema = wireSchema(
    route.body,
    'input',
  );

  return {
    requestBody: {
      required: true,
      content: Object.fromEntries(bodyMediaTypesOf(route).map((mediaType) => [
        mediaType,
        { schema },
      ])),
    },
  };
}

/**
 * Lists the `preValidation` hooks of a route: the check of its body's media type, then its own.
 *
 * @remarks
 * The media type is checked first, so a body the route does not take is a 415 whatever else is wrong.
 */
function preValidationOf(spec: Pick<RouteSpec<z.ZodType, z.ZodType>, 'body' | 'bodyMediaTypes' | 'preValidation'>): { preValidation?: ((request: FastifyRequest) => Promise<void>)[] } {
  const hooks = [
    ...(spec.body === undefined ? [] : [bodyMediaTypeCheck(bodyMediaTypesOf(spec))]),
    ...(spec.preValidation === undefined ? [] : [spec.preValidation]),
  ];

  return hooks.length === 0 ? {} : { preValidation: hooks };
}

/**
 * The routes of the API, kept so the OpenAPI 3.1 document, the authentication hook and the 405
 * answers all read the same list.
 */
export class RouteRegistry {
  readonly #routes: RouteDocumentation[] = [];

  readonly #digest: Digest;

  /**
   * Creates an empty registry.
   *
   * @param digest - The hash the `ETag` of a conditional route is made from.
   */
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
      ...this.#onSend(spec),
      ...preValidationOf(spec),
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

  #onSend(route: RouteDocumentation): { onSend?: ReturnType<typeof conditionalResponses> } {
    if (route.strongEtag === true) {
      return { onSend: strongConditionalResponses() };
    }

    return route.isConditional === true ? { onSend: conditionalResponses(this.#digest) } : {};
  }

  /** Documents a route registered with Fastify by other means, such as one that sends a prepared body. */
  describe(route: RouteDocumentation): void {
    this.#routes.push(route);
  }

  /** Tells whether the route at `url` (in Fastify's form) is reachable without an API key. */
  isPublic(url: string): boolean {
    return this.#routes.some((route) => route.url === url && route.isPublic === true);
  }

  /** Lists the methods some route answers on for a concrete path, `HEAD` included where `GET` is. */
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

  /** Builds the OpenAPI 3.1 document of every route, with the problem schema and the security scheme. */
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

    const problems = problemStatuses(
      route,
      isAuthenticated,
    );

    const responses: Record<string, JsonObject> = {};

    const headers = headersObject({
      ...route.headers,
      ...(route.isConditional === true ? { ETag: 'The weak entity tag of the body, to send back as `If-None-Match`.' } : {}),
      ...(route.strongEtag === true ? { ETag: 'The strong entity tag of the resource\'s version, to send back as `If-Match` to change it, or as `If-None-Match` to revalidate it.' } : {}),
      ...(isAuthenticated ? RATE_LIMIT_HEADERS : {}),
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

    if (answersNotModified(route)) {
      responses[String(HttpStatus.notModified)] = {
        description: 'The representation the `If-None-Match` names is still current; no body.',
        headers: {
          ETag: headers.ETag,
          ...(isAuthenticated ? headersObject(RATE_LIMIT_HEADERS) : {}),
        },
      };
    }

    const context = {
      overrides: route.problemHeaders ?? {},
      isAuthenticated,
      isBackpressured: isBackpressuredRoute(
        route.method,
        route.url,
        () => route.isPublic === true,
      ),
    };

    for (const status of problems) {
      responses[String(status)] = problemResponse(
        status,
        context,
      );
    }

    return {
      operationId: route.operationId,
      summary: route.summary,
      tags: [route.tag],
      security: isAuthenticated ? [{ [SECURITY_SCHEME]: [] }] : [],
      ...this.#parameters(route),
      ...requestBodyOf(route),
      responses,
    };
  }
}
