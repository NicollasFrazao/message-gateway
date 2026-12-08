import type { FastifyInstance, FastifyRequest } from 'fastify';
import { RateLimiterUnavailableError } from '../application/errors.js';
import type { Metrics, RateLimitDecision, RateLimiter } from '../application/ports.js';
import type { RateLimit } from '../domain/account.js';
import { BATCH_MAX_ITEMS } from '../domain/message-batch.js';
import { authenticatedAccount, isAuthenticatedRoute } from './auth.js';
import { HttpHeader, HttpStatus, RATE_LIMITER_UNAVAILABLE_RETRY_AFTER_SECONDS } from './http-constants.js';
import { HttpProblem } from './problem.js';

/** The counter incremented each time a request goes unlimited because the limiter did not answer. */
const RATE_LIMITER_UNAVAILABLE_METRIC = 'rate_limiter_unavailable';

/** The name of the only policy, as the `RateLimit` and `RateLimit-Policy` headers name it. */
const POLICY_NAME = '"default"';

/** The window of the policy, in seconds: the account's rate is a number of requests a second. */
const POLICY_WINDOW_SECONDS = 1;

/** How the API enforces the rate limits, from the composition root. */
export interface RateLimitSettings {
  /** The token buckets, shared by every replica. */
  limiter: RateLimiter;
  /** Where the unavailability of the limiter is counted. */
  metrics: Metrics;
  /** The bucket of each client IP, checked before the API key is looked up. */
  ipPolicy: RateLimit;
  /** Whether a request is refused with a 503, rather than let through, while the limiter does not answer. */
  failClosed: boolean;
}

/** What the account's bucket said about a request, and the policy it was asked with. */
interface AccountDecision {
  decision: RateLimitDecision;
  policy: RateLimit;
}

/** The decision taken on each authenticated request, read when its response is sent. */
const decisions = new WeakMap<FastifyRequest, AccountDecision>();

/** The requests on which the limiter did not answer, so no other bucket is asked about them. */
const unlimited = new WeakSet<FastifyRequest>();

/** Tells whether `value` is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object'
    && value !== null
    && !Array.isArray(value);
}

/**
 * Counts the tokens a request costs: one per message of a batch, clamped to 1..{@link BATCH_MAX_ITEMS}, and 1
 * for anything else, a body that is not a batch included.
 *
 * @param body - The parsed body, before validation.
 */
function costOf(body: unknown): number {
  if (
    !isRecord(body)
    || !Array.isArray(body.messages)
  ) {
    return 1;
  }

  return Math.min(
    BATCH_MAX_ITEMS,
    Math.max(
      1,
      body.messages.length,
    ),
  );
}

/** Builds the 429 that answers a request its bucket refused. */
function rateLimited(
  decision: RateLimitDecision,
  detail: string,
): HttpProblem {
  return new HttpProblem({
    status: HttpStatus.tooManyRequests,
    code: 'rate_limited',
    detail,
    headers: { [HttpHeader.retryAfter]: String(decision.retryAfterSeconds) },
  });
}

/** Builds the 503 that answers a request the limiter could not decide on, when failing closed. */
function rateLimiterUnavailable(): HttpProblem {
  return new HttpProblem({
    status: HttpStatus.serviceUnavailable,
    code: 'rate_limiter_unavailable',
    detail: 'the rate limiter is unavailable; retry shortly',
    headers: { [HttpHeader.retryAfter]: String(RATE_LIMITER_UNAVAILABLE_RETRY_AFTER_SECONDS) },
  });
}

/** What one consume needs. */
interface ConsumeInput {
  request: FastifyRequest;
  key: string;
  cost: number;
  policy: RateLimit;
}

/**
 * Consumes from a bucket, or, when the limiter does not answer, logs it, counts it, marks the request
 * unlimited and gives `null`.
 *
 * @throws Whatever the limiter throws other than {@link RateLimiterUnavailableError}.
 */
async function consume(
  settings: RateLimitSettings,
  input: ConsumeInput,
): Promise<RateLimitDecision | null> {
  try {
    return await settings.limiter.consume(
      input.key,
      input.cost,
      input.policy,
    );
  } catch (error) {
    if (!(error instanceof RateLimiterUnavailableError)) {
      throw error;
    }

    unlimited.add(input.request);
    settings.metrics.increment(RATE_LIMITER_UNAVAILABLE_METRIC);

    input.request.log.warn(
      {
        err: error,
        failClosed: settings.failClosed,
      },
      'rate limiter unavailable',
    );

    return null;
  }
}

/**
 * Limits the requests of each client IP to the authenticated routes, before the API key is looked up.
 *
 * @remarks
 * Register it before {@link installAuthentication}: hooks run in the order they were added, so a
 * client that guesses keys is refused here, without reaching the key store. The IP is `request.ip`,
 * the socket's address unless Fastify trusts a proxy. A refusal is a 429 with `Retry-After` and no
 * `RateLimit` headers, which describe the account's bucket.
 *
 * @param app - The app whose authenticated routes are limited.
 * @param settings - The limiter and the IP policy.
 * @param isPublic - Whether a route under `/v1/` is reachable without a key.
 */
export function installIpRateLimit(
  app: FastifyInstance,
  settings: RateLimitSettings,
  isPublic: (routeUrl: string) => boolean,
): void {
  app.addHook(
    'onRequest',
    async (request) => {
      if (!isAuthenticatedRoute(
        request.routeOptions.url,
        isPublic,
      )) {
        return;
      }

      const decision = await consume(
        settings,
        {
          request,
          key: `ip:${request.ip}`,
          cost: 1,
          policy: settings.ipPolicy,
        },
      );

      if (decision === null) {
        if (settings.failClosed) {
          throw rateLimiterUnavailable();
        }

        return;
      }

      if (!decision.allowed) {
        throw rateLimited(
          decision,
          'too many requests from this address; retry after the time Retry-After gives',
        );
      }
    },
  );
}

/** Builds the `RateLimit` and `RateLimit-Policy` headers that tell an account where its bucket stands. */
function rateLimitHeaders(entry: AccountDecision): Record<string, string> {
  return {
    [HttpHeader.rateLimitPolicy]: `${POLICY_NAME};q=${entry.policy.burst};w=${POLICY_WINDOW_SECONDS}`,
    [HttpHeader.rateLimit]: `${POLICY_NAME};r=${entry.decision.remaining};t=${entry.decision.resetSeconds}`,
  };
}

/**
 * Limits each account to its own rate, and tells it where it stands on every authenticated response.
 *
 * @remarks
 * The consume runs in `preValidation`, once the body is parsed and before it is validated, because a
 * batch costs one token per message. A request whose body never parses still costs 1, taken as its
 * response is sent, so every authenticated response carries `RateLimit` and `RateLimit-Policy`,
 * errors included. While the limiter does not answer, the request passes without those headers
 * (ADR 0006), or is refused with a 503 when failing closed.
 *
 * @param app - The app whose authenticated routes are limited.
 * @param settings - The limiter and what to do when it does not answer.
 * @param isPublic - Whether a route under `/v1/` is reachable without a key.
 */
export function installAccountRateLimit(
  app: FastifyInstance,
  settings: RateLimitSettings,
  isPublic: (routeUrl: string) => boolean,
): void {
  /** Decides on `request` for the account, now and at `cost`; `undefined` when there is none to take. */
  const decide = async (
    request: FastifyRequest,
    cost: number,
  ): Promise<AccountDecision | null | undefined> => {
    const account = authenticatedAccount(request);

    if (
      account === undefined
      || unlimited.has(request)
      || !isAuthenticatedRoute(
        request.routeOptions.url,
        isPublic,
      )
    ) {
      return undefined;
    }

    const decision = await consume(
      settings,
      {
        request,
        key: `account:${account.accountId}`,
        cost,
        policy: account.rateLimit,
      },
    );

    if (decision === null) {
      return null;
    }

    const entry = {
      decision,
      policy: account.rateLimit,
    };

    decisions.set(
      request,
      entry,
    );

    return entry;
  };

  app.addHook(
    'preValidation',
    async (request) => {
      const entry = await decide(
        request,
        costOf(request.body),
      );

      if (
        entry === null
        && settings.failClosed
      ) {
        throw rateLimiterUnavailable();
      }

      if (entry?.decision.allowed === false) {
        throw rateLimited(
          entry.decision,
          'the account is over its rate limit; retry after the time Retry-After gives',
        );
      }
    },
  );

  app.addHook(
    'onSend',
    async (
      request,
      reply,
    ) => {
      const entry = decisions.get(request) ?? await decide(
        request,
        1,
      );

      if (
        entry !== null
        && entry !== undefined
      ) {
        reply.headers(rateLimitHeaders(entry));
      }
    },
  );
}
