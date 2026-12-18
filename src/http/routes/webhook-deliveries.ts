import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { WebhookDeliveryDetail, WebhookDeliveryStatus, WebhookDeliverySummary } from '../../application/ports.js';
import type { WebhookDeliveryUseCases } from '../../application/webhook-deliveries.js';
import { WEBHOOK_EVENT_TYPES } from '../../domain/webhook.js';
import { authenticatedAccountId } from '../auth.js';
import { HttpHeader, HttpStatus } from '../http-constants.js';
import { RATE_LIMIT_HEADERS, type RouteRegistry } from '../openapi.js';
import { encodeCursor, nextPageLink, pageSchema, paginationQuery } from '../pagination.js';

const TAG = 'webhooks';

const COLLECTION_URL = '/v1/webhooks/:id/deliveries';

const ITEM_URL = `${COLLECTION_URL}/:delivery_id`;

const ATTEMPTS_URL = `${ITEM_URL}/attempts`;

/** Every status a webhook delivery may be in. */
const WEBHOOK_DELIVERY_STATUSES = [
  'pending',
  'delivered',
  'failed',
  'cancelled',
] as const satisfies readonly WebhookDeliveryStatus[];

const statusSchema = z
  .enum(WEBHOOK_DELIVERY_STATUSES)
  .describe('Where the delivery stands: `pending` until it is delivered, `failed` once given up, `cancelled` when its webhook was deleted first.');

const eventTypeSchema = z
  .enum(WEBHOOK_EVENT_TYPES)
  .describe('The event type of the status event the delivery carries.');

const deliverySummaryFields = {
  id: z.string().describe('The id of the delivery.'),
  webhookId: z.string().describe('The webhook the delivery is posted to.'),
  eventId: z.string().describe('The id of the status event, the same for every webhook that receives it, and the `id` of the payload.'),
  eventType: eventTypeSchema,
  status: statusSchema,
  attempts: z.int().min(0).describe('How many posts were made so far.'),
  lastStatusCode: z.int().nullable().describe('The HTTP status of the last answered post; `null` when none was answered or none was made.'),
  reason: z.string().nullable().describe('Why the delivery last failed, is being retried or was cancelled, such as `http_503` or `attempts_exhausted`; `null` otherwise.'),
  availableAt: z.iso.datetime().describe('When the delivery is, or was last, due.'),
  createdAt: z.iso.datetime().describe('When the status event was written, and the delivery with it.'),
  updatedAt: z.iso.datetime().describe('When the delivery last changed.'),
};

const deliverySummarySchema = z.strictObject(deliverySummaryFields);

const attemptSchema = z.strictObject({
  number: z.int().min(1).describe('The number of the attempt, from 1, without gaps.'),
  at: z.iso.datetime().describe('When the post started.'),
  statusCode: z.int().nullable().describe('The HTTP status the receiver answered with; `null` when none arrived.'),
  reason: z.string().nullable().describe('Why the attempt did not succeed, such as `http_500` or `timeout`; `null` when it did.'),
  durationMs: z.int().min(0).describe('How long the post took, in whole milliseconds.'),
});

const deliverySchema = z.strictObject({
  ...deliverySummaryFields,
  attemptHistory: z.array(attemptSchema).describe('Every recorded post, oldest first. `attempts` counts them.'),
});

const collectionParamsSchema = z.strictObject({ id: z.string().describe('The id of the webhook.') });

const itemParamsSchema = z.strictObject({
  id: z.string().describe('The id of the webhook.'),
  deliveryId: z.string().describe('The id of the delivery.'),
});

const listQuerySchema = z.strictObject({
  ...paginationQuery,
  status: statusSchema.optional().describe('Only the deliveries in this status.'),
  event: eventTypeSchema.optional().describe('Only the deliveries of this event type.'),
});

/** Maps a delivery, without its attempts, to the body the list answers with, in camelCase. */
function toSummaryBody(delivery: WebhookDeliverySummary): z.input<typeof deliverySummarySchema> {
  return {
    id: delivery.id,
    webhookId: delivery.webhookId,
    eventId: delivery.eventId,
    eventType: delivery.eventType,
    status: delivery.status,
    attempts: delivery.attempts,
    lastStatusCode: delivery.lastStatusCode,
    reason: delivery.reason,
    availableAt: delivery.availableAt.toISOString(),
    createdAt: delivery.createdAt.toISOString(),
    updatedAt: delivery.updatedAt.toISOString(),
  };
}

/** Maps a delivery and its attempts to the body the item routes answer with, in camelCase. */
function toBody(delivery: WebhookDeliveryDetail): z.input<typeof deliverySchema> {
  return {
    ...toSummaryBody(delivery),
    attemptHistory: delivery.attemptHistory.map((attempt) => ({
      number: attempt.attempt,
      at: attempt.at.toISOString(),
      statusCode: attempt.statusCode,
      reason: attempt.reason,
      durationMs: attempt.durationMs,
    })),
  };
}

/** The URL of a delivery, as its `Location` holds it. */
function itemLocation(delivery: WebhookDeliverySummary): string {
  return `/v1/webhooks/${encodeURIComponent(delivery.webhookId)}/deliveries/${encodeURIComponent(delivery.id)}`;
}

/** Registers `GET /v1/webhooks/{id}/deliveries`, newest first, with its filters. */
function registerListRoute(
  app: FastifyInstance,
  routes: RouteRegistry,
  operations: WebhookDeliveryUseCases,
): void {
  routes.add(
    app,
    {
      method: 'GET',
      url: COLLECTION_URL,
      operationId: 'listWebhookDeliveries',
      summary: 'List the deliveries of one webhook of the account, newest first',
      tag: TAG,
      params: collectionParamsSchema,
      query: listQuerySchema,
      result: pageSchema(deliverySummarySchema),
      statuses: { [HttpStatus.ok]: 'A page of deliveries, without their attempts.' },
      headers: { Link: 'The next page, as `<url>; rel="next"`; absent on the last page.' },
      problems: [HttpStatus.notFound],
      isConditional: true,
      handler: async ({
        request,
        params,
        query,
      }) => {
        const page = await operations.list({
          accountId: authenticatedAccountId(request),
          webhookId: params.id,
          limit: query.limit,
          ...(query.status === undefined ? {} : { status: query.status }),
          ...(query.event === undefined ? {} : { event: query.event }),
          ...(query.cursor === undefined ? {} : { before: query.cursor }),
        });

        const nextCursor = page.next === null ? null : encodeCursor(page.next);

        return {
          status: HttpStatus.ok,
          body: {
            data: page.deliveries.map(toSummaryBody),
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

/** Registers `GET /v1/webhooks/{id}/deliveries/{delivery_id}` and `POST /v1/webhooks/{id}/deliveries/{delivery_id}/attempts`. */
function registerItemRoutes(
  app: FastifyInstance,
  routes: RouteRegistry,
  operations: WebhookDeliveryUseCases,
): void {
  routes.add(
    app,
    {
      method: 'GET',
      url: ITEM_URL,
      operationId: 'getWebhookDelivery',
      summary: 'One delivery of a webhook of the account, with its attempts',
      tag: TAG,
      params: itemParamsSchema,
      result: deliverySchema,
      statuses: { [HttpStatus.ok]: 'The delivery, with every recorded attempt.' },
      problems: [HttpStatus.notFound],
      isConditional: true,
      handler: async ({
        request,
        params,
      }) => {
        const delivery = await operations.get({
          accountId: authenticatedAccountId(request),
          webhookId: params.id,
          id: params.deliveryId,
        });

        return {
          status: HttpStatus.ok,
          body: toBody(delivery),
        };
      },
    },
  );

  routes.add(
    app,
    {
      method: 'POST',
      url: ATTEMPTS_URL,
      operationId: 'attemptWebhookDelivery',
      summary: 'Attempt a failed delivery once more, under a new 24-hour deadline',
      tag: TAG,
      params: itemParamsSchema,
      result: deliverySchema,
      statuses: { [HttpStatus.accepted]: 'The delivery, `pending` and due now; the dispatcher posts it once more.' },
      headers: { Location: 'The URL of the delivery.' },
      problems: [
        HttpStatus.notFound,
        HttpStatus.conflict,
      ],
      problemHeaders: { [HttpStatus.conflict]: RATE_LIMIT_HEADERS },
      handler: async ({
        request,
        params,
      }) => {
        const delivery = await operations.attempt({
          accountId: authenticatedAccountId(request),
          webhookId: params.id,
          id: params.deliveryId,
        });

        return {
          status: HttpStatus.accepted,
          body: toBody(delivery),
          headers: { [HttpHeader.location]: itemLocation(delivery) },
        };
      },
    },
  );
}

/**
 * Registers the webhook delivery routes: `GET /v1/webhooks/{id}/deliveries`, `GET
 * /v1/webhooks/{id}/deliveries/{delivery_id}` and `POST
 * /v1/webhooks/{id}/deliveries/{delivery_id}/attempts`.
 *
 * @remarks
 * Every route acts for the account the API key authenticated as. A delivery reached through another
 * webhook, another account's webhook, or a deleted webhook is a 404, as an id that does not exist.
 * Both reads carry a weak `ETag`. A manual attempt answers 202 with the delivery's `Location`, and 409
 * `delivery_not_failed` unless the delivery is `failed`.
 *
 * @param app - Where the routes are registered.
 * @param routes - Where they are documented.
 * @param operations - The use cases behind them.
 */
export function registerWebhookDeliveryRoutes(
  app: FastifyInstance,
  routes: RouteRegistry,
  operations: WebhookDeliveryUseCases,
): void {
  registerListRoute(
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
