import { STATUS_CODES } from 'node:http';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ApplicationError, type ApplicationErrorCode } from '../application/errors.js';
import { DomainError } from '../domain/errors.js';
import { camelToSnake } from './case.js';
import { BEARER_SCHEME, HttpHeader, HttpStatus, IN_FLIGHT_RETRY_AFTER_SECONDS, MediaType } from './http-constants.js';

/** Where the `type` of every problem starts; the code completes it. */
const PROBLEM_TYPE_PREFIX = 'urn:message-gateway:problem:';

/** Returns the `type` of the problems with this code: a URN that names the code. */
export function problemType(code: string): string {
  return `${PROBLEM_TYPE_PREFIX}${code}`;
}

/** The first status code of the server errors. */
const FIRST_SERVER_ERROR = 500;

/** One thing wrong with a request, at a place in it. */
export interface InvalidField {
  /** The JSON Pointer (RFC 6901) into the request body, query or path parameters; `''` for the whole of it. */
  pointer: string;
  detail: string;
}

/** The problem details (RFC 9457) every error response carries, as on the wire. */
export const problemSchema = z.strictObject({
  type: z.string(),
  title: z.string(),
  status: z.int(),
  detail: z.string(),
  code: z.string(),
  request_id: z.string(),
  errors: z.array(z.strictObject({
    pointer: z.string(),
    detail: z.string(),
  })).optional(),
}).describe('Problem details (RFC 9457). `code` is stable and meant for clients to branch on.');

/** A problem details body, as on the wire. */
type Problem = z.infer<typeof problemSchema>;

/** What an {@link HttpProblem} is made of. */
interface HttpProblemInput {
  status: number;
  code: string;
  detail: string;
  errors?: InvalidField[];
  /** Headers the response must carry, such as `Allow` on a 405. */
  headers?: Readonly<Record<string, string>>;
}

/**
 * An error the HTTP layer raises itself, already knowing the problem it answers with.
 *
 * @remarks
 * `statusCode` is the property Fastify reads, so a validator that returns one keeps its status.
 */
export class HttpProblem extends Error {
  readonly statusCode: number;

  readonly code: string;

  readonly errors: InvalidField[] | undefined;

  readonly headers: Readonly<Record<string, string>>;

  constructor(input: HttpProblemInput) {
    super(input.detail);
    this.name = new.target.name;
    this.statusCode = input.status;
    this.code = input.code;
    this.errors = input.errors;
    this.headers = input.headers ?? {};
  }
}

/** The status each application error code answers with. */
const APPLICATION_ERROR_STATUS: Readonly<Record<ApplicationErrorCode, number>> = {
  unauthenticated: HttpStatus.unauthorized,
  not_found: HttpStatus.notFound,
  delivery_not_failed: HttpStatus.conflict,
  idempotency_key_in_flight: HttpStatus.conflict,
  idempotency_key_reused: HttpStatus.unprocessableContent,
  invalid_signature: HttpStatus.unauthorized,
  unknown_webhook: HttpStatus.unprocessableContent,
  validation_failed: HttpStatus.unprocessableContent,
  precondition_failed: HttpStatus.preconditionFailed,
  webhook_limit_reached: HttpStatus.unprocessableContent,
  webhook_url_not_allowed: HttpStatus.unprocessableContent,
};

/** The headers each application error code answers with, on top of the problem. */
const APPLICATION_ERROR_HEADERS: Readonly<Partial<Record<ApplicationErrorCode, Readonly<Record<string, string>>>>> = {
  unauthenticated: { [HttpHeader.wwwAuthenticate]: BEARER_SCHEME },
  idempotency_key_in_flight: { [HttpHeader.retryAfter]: String(IN_FLIGHT_RETRY_AFTER_SECONDS) },
};

/** The code of a problem raised by Fastify itself, from its status. */
const FRAMEWORK_ERROR_CODES: Readonly<Partial<Record<number, string>>> = {
  [HttpStatus.payloadTooLarge]: 'payload_too_large',
  [HttpStatus.unsupportedMediaType]: 'unsupported_media_type',
};

/** Maps an error to the problem it answers with; anything unexpected becomes a 500 that says nothing more. */
function problemFor(error: unknown): HttpProblem {
  if (error instanceof HttpProblem) {
    return error;
  }

  if (error instanceof ApplicationError) {
    const headers = APPLICATION_ERROR_HEADERS[error.code];

    return new HttpProblem({
      status: APPLICATION_ERROR_STATUS[error.code],
      code: error.code,
      detail: error.message,
      ...(headers === undefined ? {} : { headers }),
      ...(error.field === null
        ? {}
        : {
            errors: [
              {
                pointer: `/${camelToSnake(error.field)}`,
                detail: error.message,
              },
            ],
          }),
    });
  }

  if (error instanceof DomainError) {
    return new HttpProblem({
      status: HttpStatus.unprocessableContent,
      code: error.code,
      detail: error.message,
    });
  }

  const status = (error as Partial<FastifyError>).statusCode;

  if (
    status !== undefined
    && status >= HttpStatus.badRequest
    && status < FIRST_SERVER_ERROR
  ) {
    return new HttpProblem({
      status,
      code: FRAMEWORK_ERROR_CODES[status] ?? 'malformed_request',
      detail: (error as Error).message,
    });
  }

  return new HttpProblem({
    status: HttpStatus.internalServerError,
    code: 'internal_error',
    detail: 'an unexpected error occurred; quote the request id when reporting it',
  });
}

/** Sends `problem` as `application/problem+json`, with the request id and the headers it asks for. */
async function sendProblem(
  request: FastifyRequest,
  reply: FastifyReply,
  problem: HttpProblem,
): Promise<void> {
  const body: Problem = {
    type: problemType(problem.code),
    title: STATUS_CODES[problem.statusCode] ?? 'Error',
    status: problem.statusCode,
    detail: problem.message,
    code: problem.code,
    request_id: request.id,
    ...(problem.errors === undefined ? {} : { errors: problem.errors }),
  };

  // A string payload skips the route's serializer, which only knows the success bodies.
  await reply
    .code(problem.statusCode)
    .headers(problem.headers)
    .type(MediaType.problem)
    .send(JSON.stringify(body));
}

/**
 * Answers every error, and every request no route matches, with problem details.
 *
 * @remarks
 * Domain errors are 422, application errors take the status of their code, Fastify's own client
 * errors keep theirs, and anything else is a 500 whose body says nothing about the cause: the error
 * goes to the log, next to the request id the body carries.
 *
 * @param app - The app whose errors are answered.
 * @param allowedMethods - The methods some route answers on for a URL; none means 404, some means 405.
 */
export function installProblemHandling(
  app: FastifyInstance,
  allowedMethods: (url: string) => string[],
): void {
  app.setErrorHandler(async (
    error,
    request,
    reply,
  ) => {
    const problem = problemFor(error);

    if (problem.statusCode >= FIRST_SERVER_ERROR) {
      request.log.error(
        { err: error },
        'request failed',
      );
    }

    await sendProblem(
      request,
      reply,
      problem,
    );
  });

  app.setNotFoundHandler(async (
    request,
    reply,
  ) => {
    const path = request.url.split('?')[0] ?? request.url;
    const methods = allowedMethods(path);

    const problem = methods.length === 0
      ? new HttpProblem({
          status: HttpStatus.notFound,
          code: 'not_found',
          detail: `no route answers ${path}`,
        })
      : new HttpProblem({
          status: HttpStatus.methodNotAllowed,
          code: 'method_not_allowed',
          detail: `${path} answers ${methods.join(', ')}, not ${request.method}`,
          headers: { [HttpHeader.allow]: methods.join(', ') },
        });

    await sendProblem(
      request,
      reply,
      problem,
    );
  });
}
