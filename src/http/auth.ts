import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ApplicationError } from '../application/errors.js';
import { API_PREFIX, BEARER_SCHEME, HttpHeader } from './http-constants.js';

/** What the HTTP layer needs to authenticate a request: the account that owns an API key. */
export interface RequestAuthenticator {
  /**
   * The id of the account that owns `apiKey`.
   *
   * @throws {@link ApplicationError} `unauthenticated` when the key is malformed, unknown or revoked.
   */
  authenticate(apiKey: string): Promise<string>;
}

/** `Bearer <token>`, the scheme in any case, as RFC 9110 allows. */
const BEARER_CREDENTIALS = new RegExp(
  `^${BEARER_SCHEME} +(\\S+)$`,
  'iu',
);

/** The account each authenticated request acts for. */
const accountIds = new WeakMap<FastifyRequest, string>();

/** The account the request was authenticated as; `undefined` for a request that was not, such as a public route. */
export function findAuthenticatedAccountId(request: FastifyRequest): string | undefined {
  return accountIds.get(request);
}

/**
 * The account the request was authenticated as.
 *
 * @throws {@link Error} when the route is not behind authentication, which is a bug in the route.
 */
export function authenticatedAccountId(request: FastifyRequest): string {
  const accountId = findAuthenticatedAccountId(request);

  if (accountId === undefined) {
    throw new Error(`${request.routeOptions.url ?? request.url} is not behind authentication`);
  }

  return accountId;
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
 * @param authenticator - Turns a key into its account id.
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
      const routeUrl = request.routeOptions.url;

      if (
        routeUrl === undefined
        || !routeUrl.startsWith(API_PREFIX)
        || isPublic(routeUrl)
      ) {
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

      accountIds.set(
        request,
        await authenticator.authenticate(apiKey),
      );
    },
  );
}
