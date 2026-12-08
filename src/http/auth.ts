import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuthenticatedAccount } from '../application/authenticate.js';
import { ApplicationError } from '../application/errors.js';
import { API_PREFIX, BEARER_SCHEME, HttpHeader } from './http-constants.js';

/** What the HTTP layer needs to authenticate a request: the account that owns an API key. */
export interface RequestAuthenticator {
  /**
   * Finds the account that owns `apiKey`, with the rate limit it submits under.
   *
   * @throws {@link ApplicationError} `unauthenticated` when the key is malformed, unknown or revoked.
   */
  authenticate(apiKey: string): Promise<AuthenticatedAccount>;
}

/** `Bearer <token>`, the scheme in any case, as RFC 9110 allows. */
const BEARER_CREDENTIALS = new RegExp(
  `^${BEARER_SCHEME} +(\\S+)$`,
  'iu',
);

/** The account each authenticated request acts for. */
const accounts = new WeakMap<FastifyRequest, AuthenticatedAccount>();

/** Returns the account the request was authenticated as, or `undefined` when it was not (yet). */
export function authenticatedAccount(request: FastifyRequest): AuthenticatedAccount | undefined {
  return accounts.get(request);
}

/**
 * Returns the id of the account the request was authenticated as.
 *
 * @throws {@link Error} When the route is not behind authentication, which is a bug in the route.
 */
export function authenticatedAccountId(request: FastifyRequest): string {
  const account = accounts.get(request);

  if (account === undefined) {
    throw new Error(`${request.routeOptions.url ?? request.url} is not behind authentication`);
  }

  return account.accountId;
}

/**
 * Tells whether a route, by its URL in Fastify's form, needs an API key: it is under `/v1/` and not public.
 *
 * @param routeUrl - The route's URL, or `undefined` for a request no route matches.
 * @param isPublic - Whether a route under `/v1/` is reachable without a key.
 */
export function isAuthenticatedRoute(
  routeUrl: string | undefined,
  isPublic: (routeUrl: string) => boolean,
): routeUrl is string {
  return routeUrl !== undefined
    && routeUrl.startsWith(API_PREFIX)
    && !isPublic(routeUrl);
}

/**
 * Requires a valid API key, as `Authorization: Bearer <key>`, on every route under `/v1/` that is not
 * public.
 *
 * @remarks
 * A missing, malformed, unknown or revoked key is the same 401 with `WWW-Authenticate: Bearer`, so the
 * answer never tells a caller which keys exist. A path no route matches is left to the 404 handler.
 *
 * @param app - The app whose `/v1/` routes are guarded.
 * @param authenticator - Turns a key into its account and rate limit.
 * @param isPublic - Whether a route, by its URL in Fastify's form, is reachable without a key.
 */
export function installAuthentication(
  app: FastifyInstance,
  authenticator: RequestAuthenticator,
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

      const credentials = BEARER_CREDENTIALS.exec(request.headers[HttpHeader.authorization] ?? '');
      const apiKey = credentials?.[1];

      if (apiKey === undefined) {
        throw new ApplicationError(
          'unauthenticated',
          `send an API key as Authorization: ${BEARER_SCHEME} <key>`,
        );
      }

      accounts.set(
        request,
        await authenticator.authenticate(apiKey),
      );
    },
  );
}
