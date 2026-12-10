import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RevealedWebhook, VersionPrecondition, WebhookUseCases } from '../../application/webhooks.js';
import { WEBHOOK_EVENT_TYPES, WEBHOOK_URL_MAX_LENGTH, type Webhook } from '../../domain/webhook.js';
import { authenticatedAccountId } from '../auth.js';
import { expectedVersionsOf, strongEtag } from '../etag.js';
import { HttpHeader, HttpStatus, MediaType } from '../http-constants.js';
import type { RouteRegistry } from '../openapi.js';
import { encodeCursor, nextPageLink, pageSchema, paginationQuery } from '../pagination.js';

const TAG = 'webhooks';

const COLLECTION_URL = '/v1/webhooks';

const ITEM_URL = `${COLLECTION_URL}/:id`;

const ROTATIONS_URL = `${ITEM_URL}/secret-rotations`;

const urlSchema = z
  .string()
  .min(1)
  .max(WEBHOOK_URL_MAX_LENGTH)
  .describe('Where the events are posted: an `https` URL without user info or fragment, whose host is not a private or reserved address.');

const eventsSchema = z
  .array(z.enum(WEBHOOK_EVENT_TYPES))
  .min(1)
  .nullable()
  .describe('The event types the webhook receives, or `null` for every one, those added later included.');

const enabledSchema = z.boolean().describe('Whether events are delivered to the webhook.');

const webhookFields = {
  id: z.string(),
  url: z.string().describe('The URL, normalised.'),
  events: eventsSchema,
  enabled: enabledSchema,
  version: z.int().min(1).describe('Grows by one with every change; the strong `ETag` holds it.'),
  previousSecretExpiresAt: z.iso
    .datetime()
    .nullable()
    .describe('Until when the secret the last rotation replaced still signs deliveries; `null` without one.'),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
};

const webhookSchema = z.strictObject(webhookFields);

const revealedWebhookSchema = z.strictObject({
  ...webhookFields,
  secret: z.string().describe('The secret deliveries are signed with. Shown only here: store it now.'),
});

const createBodySchema = z.strictObject({
  url: urlSchema,
  events: eventsSchema.optional().describe('The event types the webhook receives; every one, those added later included, when left out or `null`.'),
  enabled: enabledSchema.optional().describe('Whether events are delivered to the webhook; `true` when left out.'),
});

const patchBodySchema = z.strictObject({
  url: urlSchema.optional(),
  events: eventsSchema.optional().describe('The event types the webhook receives; `null` for every one.'),
  enabled: enabledSchema.optional(),
});

const itemParamsSchema = z.strictObject({ id: z.string().describe('The id of the webhook.') });

const listQuerySchema = z.strictObject(paginationQuery);

/** The optional `If-Match` of a rotation. */
const OPTIONAL_IF_MATCH = {
  'If-Match': {
    description: 'The strong `ETag` of the version the request is based on, or `*`; 412 when the webhook has another version. Any version when left out.',
    required: false,
  },
};

/** Maps a webhook to the body the routes answer with, in camelCase, without its secrets. */
function toBody(webhook: Webhook): z.input<typeof webhookSchema> {
  return {
    id: webhook.id,
    url: webhook.url,
    events: webhook.events === null ? null : [...webhook.events],
    enabled: webhook.enabled,
    version: webhook.version,
    previousSecretExpiresAt: webhook.previousSecretExpiresAt?.toISOString() ?? null,
    createdAt: webhook.createdAt.toISOString(),
    updatedAt: webhook.updatedAt.toISOString(),
  };
}

/** Maps a webhook and its new secret to the body of a create or a rotation. */
function toRevealedBody(revealed: RevealedWebhook): z.input<typeof revealedWebhookSchema> {
  return {
    ...toBody(revealed.webhook),
    secret: revealed.secret,
  };
}

/** The URL of a webhook, as its `Location` holds it. */
function itemLocation(webhook: Webhook): string {
  return `${COLLECTION_URL}/${encodeURIComponent(webhook.id)}`;
}

/** The strong `ETag` of a webhook, as a header. */
function etagHeader(webhook: Webhook): Record<string, string> {
  return { [HttpHeader.etag]: strongEtag(webhook.version) };
}

/** Reads an optional `If-Match`: any version without it. */
function optionalPrecondition(request: FastifyRequest): VersionPrecondition {
  const ifMatch = request.headers[HttpHeader.ifMatch];

  return ifMatch === undefined ? 'any' : expectedVersionsOf(ifMatch);
}

/** Registers `POST /v1/webhooks` and `GET /v1/webhooks`. */
function registerCollectionRoutes(
  app: FastifyInstance,
  routes: RouteRegistry,
  operations: WebhookUseCases,
): void {
  routes.add(
    app,
    {
      method: 'POST',
      url: COLLECTION_URL,
      operationId: 'createWebhook',
      summary: 'Register a webhook, and receive its signing secret',
      tag: TAG,
      body: createBodySchema,
      result: revealedWebhookSchema,
      statuses: { [HttpStatus.created]: 'The webhook, with the secret its deliveries are signed with.' },
      headers: { Location: 'The URL of the webhook.' },
      strongEtag: true,
      handler: async ({
        request,
        body,
      }) => {
        const revealed = await operations.create({
          accountId: authenticatedAccountId(request),
          url: body.url,
          events: body.events ?? null,
          ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
        });

        return {
          status: HttpStatus.created,
          body: toRevealedBody(revealed),
          headers: {
            ...etagHeader(revealed.webhook),
            [HttpHeader.location]: itemLocation(revealed.webhook),
          },
        };
      },
    },
  );

  routes.add(
    app,
    {
      method: 'GET',
      url: COLLECTION_URL,
      operationId: 'listWebhooks',
      summary: 'List the webhooks of the account, oldest first',
      tag: TAG,
      query: listQuerySchema,
      result: pageSchema(webhookSchema),
      statuses: { [HttpStatus.ok]: 'A page of webhooks, without their secrets.' },
      headers: { Link: 'The next page, as `<url>; rel="next"`; absent on the last page.' },
      isConditional: true,
      handler: async ({
        request,
        query,
      }) => {
        const page = await operations.list({
          accountId: authenticatedAccountId(request),
          limit: query.limit,
          ...(query.cursor === undefined ? {} : { after: query.cursor }),
        });

        const nextCursor = page.next === null ? null : encodeCursor(page.next);

        return {
          status: HttpStatus.ok,
          body: {
            data: page.webhooks.map(toBody),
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

/** Registers `GET` and `PATCH /v1/webhooks/{id}`. */
function registerReadAndChangeRoutes(
  app: FastifyInstance,
  routes: RouteRegistry,
  operations: WebhookUseCases,
): void {
  routes.add(
    app,
    {
      method: 'GET',
      url: ITEM_URL,
      operationId: 'getWebhook',
      summary: 'One webhook of the account, without its secret',
      tag: TAG,
      params: itemParamsSchema,
      result: webhookSchema,
      statuses: { [HttpStatus.ok]: 'The webhook.' },
      problems: [HttpStatus.notFound],
      strongEtag: true,
      handler: async ({
        request,
        params,
      }) => {
        const webhook = await operations.get(
          authenticatedAccountId(request),
          params.id,
        );

        return {
          status: HttpStatus.ok,
          body: toBody(webhook),
          headers: etagHeader(webhook),
        };
      },
    },
  );

  routes.add(
    app,
    {
      method: 'PATCH',
      url: ITEM_URL,
      operationId: 'updateWebhook',
      summary: 'Change a webhook with a JSON Merge Patch',
      tag: TAG,
      params: itemParamsSchema,
      body: patchBodySchema,
      bodyMediaTypes: [MediaType.mergePatch],
      result: webhookSchema,
      statuses: { [HttpStatus.ok]: 'The webhook, changed; the same version when nothing differed.' },
      problems: [HttpStatus.notFound],
      strongEtag: true,
      requiresIfMatch: true,
      handler: async ({
        request,
        params,
        body,
      }) => {
        const expected = expectedVersionsOf(request.headers[HttpHeader.ifMatch]);

        const webhook = await operations.update({
          accountId: authenticatedAccountId(request),
          id: params.id,
          changes: {
            ...(body.url === undefined ? {} : { url: body.url }),
            ...(body.events === undefined ? {} : { events: body.events }),
            ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
          },
          expected,
        });

        return {
          status: HttpStatus.ok,
          body: toBody(webhook),
          headers: etagHeader(webhook),
        };
      },
    },
  );
}

/** Registers `DELETE /v1/webhooks/{id}` and `POST /v1/webhooks/{id}/secret-rotations`. */
function registerDeleteAndRotationRoutes(
  app: FastifyInstance,
  routes: RouteRegistry,
  operations: WebhookUseCases,
): void {
  routes.add(
    app,
    {
      method: 'DELETE',
      url: ITEM_URL,
      operationId: 'deleteWebhook',
      summary: 'Delete a webhook, which frees its slot',
      tag: TAG,
      params: itemParamsSchema,
      statuses: { [HttpStatus.noContent]: 'The webhook is deleted.' },
      problems: [HttpStatus.notFound],
      requiresIfMatch: true,
      handler: async ({
        request,
        params,
      }) => {
        const expected = expectedVersionsOf(request.headers[HttpHeader.ifMatch]);

        await operations.delete({
          accountId: authenticatedAccountId(request),
          id: params.id,
          expected,
        });

        return {
          status: HttpStatus.noContent,
          body: undefined,
        };
      },
    },
  );

  routes.add(
    app,
    {
      method: 'POST',
      url: ROTATIONS_URL,
      operationId: 'rotateWebhookSecret',
      summary: 'Give a webhook a new signing secret; the replaced one keeps signing for 24 hours',
      tag: TAG,
      params: itemParamsSchema,
      requestHeaders: OPTIONAL_IF_MATCH,
      result: revealedWebhookSchema,
      statuses: { [HttpStatus.created]: 'The rotation: the webhook, with its new secret.' },
      problems: [
        HttpStatus.notFound,
        HttpStatus.preconditionFailed,
      ],
      strongEtag: true,
      handler: async ({
        request,
        params,
      }) => {
        const revealed = await operations.rotateSecret({
          accountId: authenticatedAccountId(request),
          id: params.id,
          expected: optionalPrecondition(request),
        });

        return {
          status: HttpStatus.created,
          body: toRevealedBody(revealed),
          headers: etagHeader(revealed.webhook),
        };
      },
    },
  );
}

/**
 * Registers the webhook routes: `POST` and `GET /v1/webhooks`, `GET`, `PATCH` and `DELETE
 * /v1/webhooks/{id}`, and `POST /v1/webhooks/{id}/secret-rotations`.
 *
 * @remarks
 * Every route acts for the account the API key authenticated as; another account's webhook is a 404,
 * as an id that does not exist. The signing secret is answered by a create and a rotation only. Writes
 * are fenced by the strong `ETag` of the webhook's version: `PATCH` and `DELETE` require `If-Match`, a
 * rotation honours it when sent. A create and a rotation answer 201, a create with its `Location`.
 *
 * @param app - Where the routes are registered.
 * @param routes - Where they are documented.
 * @param operations - The use cases behind them.
 */
export function registerWebhookRoutes(
  app: FastifyInstance,
  routes: RouteRegistry,
  operations: WebhookUseCases,
): void {
  registerCollectionRoutes(
    app,
    routes,
    operations,
  );

  registerReadAndChangeRoutes(
    app,
    routes,
    operations,
  );

  registerDeleteAndRotationRoutes(
    app,
    routes,
    operations,
  );
}
