import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { messageRepresentation } from '../../application/message-representation.js';
import type { MessageSubmission, MessageUseCases } from '../../application/messages.js';
import type { MessageSummary, PreparedResponse, StoredMessage } from '../../application/ports.js';
import type { MessageEvent } from '../../domain/message.js';
import { CHANNELS } from '../../domain/channel.js';
import { IDEMPOTENCY_KEY_MAX_LENGTH } from '../../domain/idempotency-key.js';
import { MESSAGE_WEBHOOK_IDS_MAX } from '../../domain/message.js';
import { authenticatedAccountId } from '../auth.js';
import { freeFormMap } from '../free-form.js';
import { HttpHeader, HttpStatus, MediaType } from '../http-constants.js';
import type { RouteDocumentation, RouteRegistry } from '../openapi.js';
import { encodeCursor, encodeEventCursor, eventPaginationQuery, nextPageLink, pageSchema, paginationQuery } from '../pagination.js';
import { HttpProblem } from '../problem.js';
import { bodyMediaTypeCheck, serializerFor } from '../validation.js';

const TAG = 'messages';

const COLLECTION_URL = '/v1/messages';

const ITEM_URL = `${COLLECTION_URL}/:id`;

const EVENTS_URL = `${ITEM_URL}/events`;

/** The longest batch id, as the `messages.batch_id` CHECK allows it. */
const BATCH_ID_MAX_LENGTH = 128;

const LINK_DESCRIPTION = 'The next page, as `<url>; rel="next"`; absent on the last page.';

/** The header a submission must carry, as the document names it. */
const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

const MESSAGE_STATUSES = [
  'accepted',
  'queued',
  'sending',
  'sent',
  'delivered',
  'failed',
  'rejected',
] as const;

/** Builds a flat map of strings whose keys are the client's, kept as written. */
function stringMap(description: string) {
  return freeFormMap(z.record(
    z.string(),
    z.string(),
  ).describe(description));
}

const METADATA_DESCRIPTION = 'The client\'s own string values, up to 16 entries; the keys are kept exactly as written.';

const PUSH_DATA_DESCRIPTION = 'String values handed to the app with the notification, up to 32 entries; the keys are kept exactly as written.';

/** The webhooks a submission names: 1 to 10 distinct ids, checked against the account's by the use case. */
const webhookIdsSchema = z
  .array(z.string())
  .min(1)
  .max(MESSAGE_WEBHOOK_IDS_MAX)
  .refine(
    (ids) => new Set(ids).size === ids.length,
    { error: 'must not repeat an id' },
  )
  .meta({ uniqueItems: true })
  .optional()
  .describe(`The webhooks that receive the events of the message: 1 to ${MESSAGE_WEBHOOK_IDS_MAX} distinct ids of enabled webhooks of the account, each still filtered by its events. Every webhook of the account when left out.`);

/** What every submission carries, whatever its channel. */
const envelope = {
  recipient: z.string().describe('An e-mail address, a phone number (E.164 once separators are removed) or a device token, for the channel; it is normalised.'),
  metadata: stringMap(METADATA_DESCRIPTION).optional(),
  scheduledAt: z.iso.datetime({ offset: true }).optional().describe('When to send the message; as soon as possible when left out.'),
  expiresAt: z.iso.datetime({ offset: true }).optional().describe('When the message stops being worth sending: it fails as `expired` rather than be sent after it. It must be after `scheduled_at`, or after now without one; the global deadline still applies when it comes first.'),
  webhookIds: webhookIdsSchema,
};

const emailSubmissionSchema = z.strictObject({
  channel: z.literal('email'),
  ...envelope,
  content: z.strictObject({
    subject: z.string(),
    text: z.string().describe('The plain-text body.'),
    html: z.string().optional().describe('An HTML body, sent next to the text one.'),
  }),
});

const smsSubmissionSchema = z.strictObject({
  channel: z.literal('sms'),
  ...envelope,
  content: z.strictObject({ text: z.string().describe('Up to 1600 characters; sent in as many segments as it needs.') }),
});

const pushSubmissionSchema = z.strictObject({
  channel: z.literal('push'),
  ...envelope,
  content: z.strictObject({
    title: z.string(),
    body: z.string(),
    data: stringMap(PUSH_DATA_DESCRIPTION).optional(),
  }),
});

const submitBodySchema = z.discriminatedUnion(
  'channel',
  [
    emailSubmissionSchema,
    smsSubmissionSchema,
    pushSubmissionSchema,
  ],
);

/** The key a batch item may carry, checked by the use case so a bad one fails only its item. */
const itemKey = { idempotencyKey: z.string().optional().describe(`The item's own idempotency key, 1 to ${IDEMPOTENCY_KEY_MAX_LENGTH} characters, shared with single submissions: the same key and message replay the message, another message makes the item invalid.`) };

/** One message of a batch: a submission, as `POST /v1/messages` takes it, and its own optional key. */
export const batchItemSchema = z.discriminatedUnion(
  'channel',
  [
    emailSubmissionSchema.extend(itemKey),
    smsSubmissionSchema.extend(itemKey),
    pushSubmissionSchema.extend(itemKey),
  ],
);

const eventSchema = z.strictObject({
  type: z.enum(MESSAGE_STATUSES).describe('The status the message entered.'),
  at: z.iso.datetime(),
  attempt: z.int().nullable().describe('The number of the latest attempt; null before the first.'),
  provider: z.string().nullable().describe('The provider of the latest attempt; null before the first.'),
  reason: z.string().nullable().describe('Why, for a rejection, a failure or a retry, such as `opted_out`.'),
});

const contentSchema = z.union([
  z.strictObject({
    subject: z.string(),
    text: z.string(),
    html: z.string().nullable(),
  }).describe('E-mail content.'),
  z.strictObject({
    text: z.string(),
    encoding: z.enum([
      'gsm7',
      'ucs2',
    ]),
    segments: z.int().describe('How many SMS the text is sent as.'),
  }).describe('SMS content.'),
  z.strictObject({
    title: z.string(),
    body: z.string(),
    data: stringMap(PUSH_DATA_DESCRIPTION),
  }).describe('Push content.'),
]);

const messageSummarySchema = z.strictObject({
  id: z.string(),
  status: z.enum(MESSAGE_STATUSES).describe('Where the message is in its delivery; `rejected` when the recipient opted out.'),
  channel: z.enum(CHANNELS),
  recipient: z.string().describe('The recipient, normalised.'),
  content: contentSchema,
  metadata: stringMap(METADATA_DESCRIPTION),
  scheduledAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime().describe('The effective deadline: the earlier of the `expires_at` the message was submitted with and the global deadline, a fixed time after it is due (its `scheduled_at`, or its acceptance without one). It is never null: a message submitted without `expires_at` has the global deadline. Past it, the message fails as `expired` instead of being sent.'),
  attempts: z.int(),
  createdAt: z.iso.datetime().describe('When the message was accepted.'),
  webhookIds: z.array(z.string()).nullable().describe('The webhooks the message named, in its order; null when it named none, and every webhook of the account receives its events.'),
});

const messageSchema = messageSummarySchema.extend({ events: z.array(eventSchema).describe('Every status change, oldest first.') });

const itemParamsSchema = z.strictObject({ id: z.string().describe('The id of the message.') });

const eventsQuerySchema = z.strictObject(eventPaginationQuery);

const listQuerySchema = z
  .strictObject({
    ...paginationQuery,
    status: z.enum(MESSAGE_STATUSES).optional().describe('Only the messages in this status.'),
    channel: z.enum(CHANNELS).optional().describe('Only the messages of this channel.'),
    batchId: z.string().min(1).max(BATCH_ID_MAX_LENGTH).optional().describe('Only the messages of this batch.'),
    createdFrom: z.iso.datetime({ offset: true }).optional().describe('Only the messages created at or after this time.'),
    createdTo: z.iso.datetime({ offset: true }).optional().describe('Only the messages created before this time; it must be after `created_from`.'),
  })
  .superRefine((
    query,
    context,
  ) => {
    if (
      query.createdFrom !== undefined
      && query.createdTo !== undefined
      && Date.parse(query.createdFrom) >= Date.parse(query.createdTo)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['createdTo'],
        message: 'must be after created_from',
      });
    }
  });

/** Maps an event to the body the routes answer with, in camelCase. */
function toEventBody(event: MessageEvent): z.input<typeof eventSchema> {
  return {
    type: event.type,
    at: event.at.toISOString(),
    attempt: event.attempt,
    provider: event.provider,
    reason: event.reason,
  };
}

/** Maps a message, without its events, to the body the list answers with, in camelCase. */
function toSummaryBody(
  message: MessageSummary,
  messageTtlSeconds: number,
): z.input<typeof messageSummarySchema> {
  return messageRepresentation(
    message,
    messageTtlSeconds,
  );
}

/** Maps a message to the body the routes answer with, in camelCase. */
function toBody(
  message: StoredMessage,
  messageTtlSeconds: number,
): z.input<typeof messageSchema> {
  return {
    ...toSummaryBody(
      message,
      messageTtlSeconds,
    ),
    events: message.events.map(toEventBody),
  };
}

/** Builds the `Link` header of a page whose next cursor is `nextCursor`; none on the last page. */
function linkHeaders(
  requestUrl: string,
  nextCursor: string | null,
): Record<string, string> {
  return nextCursor === null
    ? {}
    : {
        [HttpHeader.link]: nextPageLink(
          requestUrl,
          nextCursor,
        ),
      };
}

/** Registers `GET /v1/messages`, newest first, with its filters. */
function registerListRoute(
  app: FastifyInstance,
  routes: RouteRegistry,
  operations: MessageUseCases,
  messageTtlSeconds: number,
): void {
  routes.add(
    app,
    {
      method: 'GET',
      url: COLLECTION_URL,
      operationId: 'listMessages',
      summary: 'List the messages of the account, newest first',
      tag: TAG,
      query: listQuerySchema,
      result: pageSchema(messageSummarySchema),
      statuses: { [HttpStatus.ok]: 'A page of messages, without their events.' },
      headers: { Link: LINK_DESCRIPTION },
      isConditional: true,
      handler: async ({
        request,
        query,
      }) => {
        const page = await operations.list({
          accountId: authenticatedAccountId(request),
          limit: query.limit,
          ...(query.status === undefined ? {} : { status: query.status }),
          ...(query.channel === undefined ? {} : { channel: query.channel }),
          ...(query.batchId === undefined ? {} : { batchId: query.batchId }),
          ...(query.createdFrom === undefined ? {} : { createdFrom: new Date(query.createdFrom) }),
          ...(query.createdTo === undefined ? {} : { createdTo: new Date(query.createdTo) }),
          ...(query.cursor === undefined ? {} : { before: query.cursor }),
        });

        const nextCursor = page.next === null ? null : encodeCursor(page.next);

        return {
          status: HttpStatus.ok,
          body: {
            data: page.messages.map((message) => toSummaryBody(
              message,
              messageTtlSeconds,
            )),
            nextCursor,
          },
          headers: linkHeaders(
            request.url,
            nextCursor,
          ),
        };
      },
    },
  );
}

/** Registers `GET /v1/messages/{id}/events`, oldest first. */
function registerEventsRoute(
  app: FastifyInstance,
  routes: RouteRegistry,
  operations: MessageUseCases,
): void {
  routes.add(
    app,
    {
      method: 'GET',
      url: EVENTS_URL,
      operationId: 'listMessageEvents',
      summary: 'List the status changes of one message of the account, oldest first',
      tag: TAG,
      params: itemParamsSchema,
      query: eventsQuerySchema,
      result: pageSchema(eventSchema),
      statuses: { [HttpStatus.ok]: 'A page of events.' },
      headers: { Link: LINK_DESCRIPTION },
      problems: [HttpStatus.notFound],
      isConditional: true,
      handler: async ({
        request,
        params,
        query,
      }) => {
        const page = await operations.listEvents(
          authenticatedAccountId(request),
          params.id,
          {
            limit: query.limit,
            ...(query.cursor === undefined ? {} : { after: query.cursor }),
          },
        );

        const nextCursor = page.next === null ? null : encodeEventCursor(page.next);

        return {
          status: HttpStatus.ok,
          body: {
            data: page.events.map(toEventBody),
            nextCursor,
          },
          headers: linkHeaders(
            request.url,
            nextCursor,
          ),
        };
      },
    },
  );
}

/** Maps a validated body, or batch item, to the submission the use case takes: dates parsed, absent fields left out. */
export function toSubmission(body: z.output<typeof submitBodySchema>): MessageSubmission {
  const common = {
    recipient: body.recipient,
    ...(body.metadata === undefined ? {} : { metadata: body.metadata }),
    ...(body.scheduledAt === undefined ? {} : { scheduledAt: new Date(body.scheduledAt) }),
    ...(body.expiresAt === undefined ? {} : { expiresAt: new Date(body.expiresAt) }),
    ...(body.webhookIds === undefined ? {} : { webhookIds: body.webhookIds }),
  };

  switch (body.channel) {
    case 'email':
      return {
        ...common,
        channel: body.channel,
        content: {
          subject: body.content.subject,
          text: body.content.text,
          ...(body.content.html === undefined ? {} : { html: body.content.html }),
        },
      };
    case 'sms':
      return {
        ...common,
        channel: body.channel,
        content: { text: body.content.text },
      };
    case 'push':
      return {
        ...common,
        channel: body.channel,
        content: {
          title: body.content.title,
          body: body.content.body,
          ...(body.content.data === undefined ? {} : { data: body.content.data }),
        },
      };
  }
}

const serializeMessage = serializerFor(messageSchema);

/**
 * Builds what answers a submission of a message: 201, its `Location`, and its body as the serializer
 * writes it, its deadline counted with `messageTtlSeconds`.
 */
export function messageResponder(messageTtlSeconds: number): (message: StoredMessage) => PreparedResponse {
  return (message) => ({
    status: HttpStatus.created,
    headers: { [HttpHeader.location]: `${COLLECTION_URL}/${encodeURIComponent(message.id)}` },
    body: serializeMessage(toBody(
      message,
      messageTtlSeconds,
    )),
  });
}

/** Describes the `Idempotency-Key` header of a submission for the document. */
export function idempotencyKeyHeader(description: string): NonNullable<RouteDocumentation['requestHeaders']> {
  return {
    [IDEMPOTENCY_KEY_HEADER]: {
      description: `${description} 1 to ${IDEMPOTENCY_KEY_MAX_LENGTH} characters; the same key and body get the first response again, and another body gets a 422.`,
      required: true,
      schema: {
        type: 'string',
        minLength: 1,
        maxLength: IDEMPOTENCY_KEY_MAX_LENGTH,
      },
    },
  };
}

/**
 * Reads the `Idempotency-Key` of a submission request.
 *
 * @throws {@link HttpProblem} 400 `idempotency_key_missing` when the request has none.
 */
export function requireIdempotencyKey(request: FastifyRequest): string {
  const idempotencyKey = request.headers[HttpHeader.idempotencyKey];

  if (typeof idempotencyKey !== 'string') {
    throw new HttpProblem({
      status: HttpStatus.badRequest,
      code: 'idempotency_key_missing',
      detail: `a submission needs an ${IDEMPOTENCY_KEY_HEADER} header`,
    });
  }

  return idempotencyKey;
}

/** Registers `POST /v1/messages`, which sends a prepared body so a replay is the same bytes. */
function registerSubmitRoute(
  app: FastifyInstance,
  routes: RouteRegistry,
  operations: MessageUseCases,
  messageTtlSeconds: number,
): void {
  const respond = messageResponder(messageTtlSeconds);

  routes.describe({
    method: 'POST',
    url: COLLECTION_URL,
    operationId: 'submitMessage',
    summary: 'Submit a message for delivery',
    tag: TAG,
    body: submitBodySchema,
    result: messageSchema,
    statuses: { [HttpStatus.created]: 'The message, `queued` or `rejected`; a retry with the same key and body gets the same response, byte for byte.' },
    headers: { Location: 'The URL of the message.' },
    requestHeaders: idempotencyKeyHeader('A key of the client\'s choosing that makes a retry safe, shared with the keys of batch items:'),
    problems: [HttpStatus.conflict],
  });

  app.route({
    method: 'POST',
    url: COLLECTION_URL,
    schema: { body: submitBodySchema },
    preValidation: bodyMediaTypeCheck([MediaType.json]),
    handler: async (
      request,
      reply,
    ) => {
      const { response } = await operations.submit({
        accountId: authenticatedAccountId(request),
        idempotencyKey: requireIdempotencyKey(request),
        submission: toSubmission(request.body as z.output<typeof submitBodySchema>),
        respond,
      });

      return reply.code(response.status).headers(response.headers).type(MediaType.json).send(response.body);
    },
  });
}

/**
 * Registers the message routes: `POST` and `GET /v1/messages`, `GET /v1/messages/{id}` and
 * `GET /v1/messages/{id}/events`.
 *
 * @remarks
 * A submission needs an `Idempotency-Key`. Its response is serialized before the transaction commits
 * and stored with the key, so a retry gets the same status, `Location` and bytes. Every route acts for
 * the account the API key authenticated as; another account's message id is a 404, the same answer
 * as an id that does not exist, and the list never holds another account's messages. The list is
 * newest first, unlike the opt-outs, and its events oldest first. Every message carries `expires_at`,
 * its effective deadline.
 *
 * @param app - Where the routes are registered.
 * @param routes - Where they are documented.
 * @param operations - The use cases behind them.
 * @param messageTtlSeconds - How long after it is due any message stops being worth sending, which bounds each `expires_at`.
 */
export function registerMessageRoutes(
  app: FastifyInstance,
  routes: RouteRegistry,
  operations: MessageUseCases,
  messageTtlSeconds: number,
): void {
  registerSubmitRoute(
    app,
    routes,
    operations,
    messageTtlSeconds,
  );

  registerListRoute(
    app,
    routes,
    operations,
    messageTtlSeconds,
  );

  registerEventsRoute(
    app,
    routes,
    operations,
  );

  routes.add(
    app,
    {
      method: 'GET',
      url: ITEM_URL,
      operationId: 'getMessage',
      summary: 'One message of the account, with its status history',
      tag: TAG,
      params: itemParamsSchema,
      result: messageSchema,
      statuses: { [HttpStatus.ok]: 'The message.' },
      problems: [HttpStatus.notFound],
      isConditional: true,
      handler: async ({
        request,
        params,
      }) => ({
        status: HttpStatus.ok,
        body: toBody(
          await operations.get(
            authenticatedAccountId(request),
            params.id,
          ),
          messageTtlSeconds,
        ),
      }),
    },
  );
}
