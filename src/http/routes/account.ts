import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Account } from '../../domain/account.js';
import { authenticatedAccountId } from '../auth.js';
import { HttpStatus } from '../http-constants.js';
import type { RouteRegistry } from '../openapi.js';

/**
 * The account with this id.
 *
 * @throws {@link ApplicationError} `not_found` when there is none.
 */
export type AccountLookup = (accountId: string) => Promise<Account>;

const accountSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  rateLimitPerSecond: z.int().positive(),
  burst: z.int().positive(),
});

/**
 * Registers `GET /v1/account`: the account the API key belongs to.
 *
 * @remarks
 * The account is the one the key authenticated, never one named in the request, so no request can
 * read another account.
 */
export function registerAccountRoutes(
  app: FastifyInstance,
  routes: RouteRegistry,
  getAccount: AccountLookup,
): void {
  routes.add(
    app,
    {
      method: 'GET',
      url: '/v1/account',
      operationId: 'getAccount',
      summary: 'The account the API key belongs to',
      tag: 'account',
      result: accountSchema,
      statuses: { [HttpStatus.ok]: 'The account, with its rate limit.' },
      problems: [HttpStatus.notFound],
      handler: async ({ request }) => {
        const account = await getAccount(authenticatedAccountId(request));

        return {
          status: HttpStatus.ok,
          body: {
            id: account.id,
            name: account.name,
            rateLimitPerSecond: account.rateLimit.perSecond,
            burst: account.rateLimit.burst,
          },
        };
      },
    },
  );
}
