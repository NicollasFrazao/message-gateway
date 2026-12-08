import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { OptOutUseCases } from '../../application/opt-outs.js';
import { CHANNELS } from '../../domain/channel.js';
import type { OptOut } from '../../domain/opt-out.js';
import { authenticatedAccountId } from '../auth.js';
import { HttpHeader, HttpStatus } from '../http-constants.js';
import type { RouteRegistry } from '../openapi.js';
import { encodeCursor, nextPageLink, pageSchema, paginationQuery } from '../pagination.js';

const TAG = 'opt-outs';

const COLLECTION_URL = '/v1/opt-outs';

const ITEM_URL = `${COLLECTION_URL}/:id`;

const channelSchema = z.enum(CHANNELS).describe('The channel the recipient opted out of.');

const optOutSchema = z.strictObject({
  id: z.string(),
  channel: channelSchema,
  recipient: z.string().describe('The recipient, normalised: an e-mail address with its domain lower-cased, an E.164 phone number, or a device token.'),
  createdAt: z.iso.datetime().describe('When the recipient opted out.'),
});

const createBodySchema = z.strictObject({
  channel: channelSchema,
  recipient: z.string().min(1).describe('The e-mail address, phone number or device token, as the client has it; it is normalised.'),
});

const itemParamsSchema = z.strictObject({ id: z.string().describe('The id of the opt-out.') });

const listQuerySchema = z.strictObject({
  ...paginationQuery,
  channel: channelSchema.optional().describe('Only the opt-outs of this channel.'),
});

/** Maps an opt-out to the body the routes answer with, in camelCase. */
function toBody(optOut: OptOut): z.input<typeof optOutSchema> {
  return {
    id: optOut.id,
    channel: optOut.channel,
    recipient: optOut.recipient,
    createdAt: optOut.createdAt.toISOString(),
  };
}

/** Registers `POST /v1/opt-outs` and `GET /v1/opt-outs`. */
function registerCollectionRoutes(
  app: FastifyInstance,
  routes: RouteRegistry,
  operations: OptOutUseCases,
): void {
  routes.add(
    app,
    {
      method: 'POST',
      url: COLLECTION_URL,
      operationId: 'createOptOut',
      summary: 'Opt a recipient out of a channel',
      tag: TAG,
      body: createBodySchema,
      result: optOutSchema,
      statuses: {
        [HttpStatus.created]: 'The opt-out, stored by this request.',
        [HttpStatus.ok]: 'The opt-out the account already had for this channel and recipient, unchanged.',
      },
      handler: async ({
        request,
        body,
      }) => {
        const stored = await operations.create({
          accountId: authenticatedAccountId(request),
          channel: body.channel,
          recipient: body.recipient,
        });

        return {
          status: stored.created ? HttpStatus.created : HttpStatus.ok,
          body: toBody(stored.optOut),
        };
      },
    },
  );

  routes.add(
    app,
    {
      method: 'GET',
      url: COLLECTION_URL,
      operationId: 'listOptOuts',
      summary: 'List the opt-outs of the account, oldest first',
      tag: TAG,
      query: listQuerySchema,
      result: pageSchema(optOutSchema),
      statuses: { [HttpStatus.ok]: 'A page of opt-outs.' },
      headers: { Link: 'The next page, as `<url>; rel="next"`; absent on the last page.' },
      isConditional: true,
      handler: async ({
        request,
        query,
      }) => {
        const page = await operations.list({
          accountId: authenticatedAccountId(request),
          limit: query.limit,
          ...(query.channel === undefined ? {} : { channel: query.channel }),
          ...(query.cursor === undefined ? {} : { after: query.cursor }),
        });

        const nextCursor = page.next === null ? null : encodeCursor(page.next);

        return {
          status: HttpStatus.ok,
          body: {
            data: page.optOuts.map(toBody),
            nextCursor,
          },
          headers: nextCursor === null
            ? {}
            : {
                [HttpHeader.link]: nextPageLink(
                  request.url,
                  nextCursor,
                ),
              },
        };
      },
    },
  );
}

/** Registers `GET /v1/opt-outs/{id}` and `DELETE /v1/opt-outs/{id}`. */
function registerItemRoutes(
  app: FastifyInstance,
  routes: RouteRegistry,
  operations: OptOutUseCases,
): void {
  routes.add(
    app,
    {
      method: 'GET',
      url: ITEM_URL,
      operationId: 'getOptOut',
      summary: 'One opt-out of the account',
      tag: TAG,
      params: itemParamsSchema,
      result: optOutSchema,
      statuses: { [HttpStatus.ok]: 'The opt-out.' },
      problems: [HttpStatus.notFound],
      isConditional: true,
      handler: async ({
        request,
        params,
      }) => ({
        status: HttpStatus.ok,
        body: toBody(await operations.get(
          authenticatedAccountId(request),
          params.id,
        )),
      }),
    },
  );

  routes.add(
    app,
    {
      method: 'DELETE',
      url: ITEM_URL,
      operationId: 'deleteOptOut',
      summary: 'Delete an opt-out, so the recipient may be sent to again',
      tag: TAG,
      params: itemParamsSchema,
      statuses: { [HttpStatus.noContent]: 'The opt-out is deleted.' },
      problems: [HttpStatus.notFound],
      handler: async ({
        request,
        params,
      }) => {
        await operations.delete(
          authenticatedAccountId(request),
          params.id,
        );

        return {
          status: HttpStatus.noContent,
          body: undefined,
        };
      },
    },
  );
}

/**
 * Registers the opt-out routes: `POST` and `GET /v1/opt-outs`, `GET` and `DELETE /v1/opt-outs/{id}`.
 *
 * @remarks
 * Every route acts for the account the API key authenticated as. Another account's opt-out id is a
 * 404, the same answer as an id that does not exist, so ids reveal nothing across accounts. Creating
 * an opt-out the account already has is a 200 with the stored one, so a retry is safe.
 *
 * @param app - Where the routes are registered.
 * @param routes - Where they are documented.
 * @param operations - The use cases behind them.
 */
export function registerOptOutRoutes(
  app: FastifyInstance,
  routes: RouteRegistry,
  operations: OptOutUseCases,
): void {
  registerCollectionRoutes(
    app,
    routes,
    operations,
  );

  registerItemRoutes(
    app,
    routes,
    operations,
  );
}
