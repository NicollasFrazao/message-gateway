import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance } from 'fastify';
import { findAuthenticatedAccountId } from './auth.js';
import { HttpHeader, HttpStatus } from './http-constants.js';
import { HttpProblem } from './problem.js';

/** How many requests one caller may make in a window, before the next one is refused with a 429. */
export interface RequestLimit {
  /** The most requests a caller may make in one window. */
  max: number;
  /** How long a window lasts, in seconds. */
  windowSeconds: number;
}

/** The ceiling every caller gets: generous, so it only stops a runaway client. */
export const DEFAULT_REQUEST_LIMIT: RequestLimit = {
  max: 600,
  windowSeconds: 60,
};

const MILLISECONDS_PER_SECOND = 1000;

/**
 * Refuses a caller's requests with a 429 once it passes `limit` in a window.
 *
 * @remarks
 * A coarse guard against a runaway client, counted in the memory of the process: an authenticated
 * request counts against its account, any other against its IP address. It runs as a `preHandler`,
 * after authentication, so it knows the account. The per-account limits of `accounts`
 * (`rate_limit_per_sec`, `burst`), shared across processes, come with the rate-limit phase. Only
 * `Retry-After` is added to the response; the refusal is problem details with code `rate_limited`.
 *
 * @param app - The app whose routes are limited; call it before the routes are registered.
 * @param limit - How many requests a caller may make in a window.
 */
export function installRequestLimit(
  app: FastifyInstance,
  limit: RequestLimit,
): void {
  void app.register(
    rateLimit,
    {
      global: true,
      hook: 'preHandler',
      max: limit.max,
      timeWindow: limit.windowSeconds * MILLISECONDS_PER_SECOND,
      keyGenerator: (request) => {
        const accountId = findAuthenticatedAccountId(request);

        return accountId === undefined ? `ip:${request.ip}` : `account:${accountId}`;
      },
      addHeadersOnExceeding: {
        'x-ratelimit-limit': false,
        'x-ratelimit-remaining': false,
        'x-ratelimit-reset': false,
      },
      addHeaders: {
        'x-ratelimit-limit': false,
        'x-ratelimit-remaining': false,
        'x-ratelimit-reset': false,
        'retry-after': true,
      },
      errorResponseBuilder: (
        _request,
        context,
      ) => new HttpProblem({
        status: HttpStatus.tooManyRequests,
        code: 'rate_limited',
        detail: `more than ${context.max} requests in ${limit.windowSeconds} seconds; retry after ${context.after}`,
        headers: { [HttpHeader.retryAfter]: String(Math.ceil(context.ttl / MILLISECONDS_PER_SECOND)) },
      }),
    },
  );
}
