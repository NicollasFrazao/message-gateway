import { STATUS_CODES } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { MessageBatchUseCases } from '../../application/message-batches.js';
import type { StoredMessageBatch } from '../../application/ports.js';
import { BATCH_MAX_ITEMS, type BatchItemResult } from '../../domain/message-batch.js';
import { authenticatedAccountId } from '../auth.js';
import { camelToSnake } from '../case.js';
import { HttpHeader, HttpStatus, MediaType } from '../http-constants.js';
import type { RouteRegistry } from '../openapi.js';
import { problemSchema, problemType } from '../problem.js';
import { bodyMediaTypeCheck, serializerFor } from '../validation.js';
import { batchItemSchema, idempotencyKeyHeader, messageResponder, requireIdempotencyKey, toSubmission } from './messages.js';

const TAG = 'messages';

const COLLECTION_URL = '/v1/message-batches';

const ITEM_URL = `${COLLECTION_URL}/:id`;

/** Where the items are in the body, and so where the pointer of an invalid item starts. */
const ITEMS_PROPERTY = 'messages';

const submitBodySchema = z.strictObject({
  [ITEMS_PROPERTY]: z
    .array(batchItemSchema)
    .min(1)
    .max(BATCH_MAX_ITEMS)
    .describe(`1 to ${BATCH_MAX_ITEMS} messages, each as \`POST /v1/messages\` takes it, with an optional key of its own.`),
});

/** The problem of an invalid item: problem details without a request id, as it outlives its request. */
const itemProblemSchema = problemSchema.omit({ request_id: true });

const resultSchema = z.strictObject({
  outcome: z.enum([
    'accepted',
    'rejected',
    'replayed',
    'invalid',
  ]).describe('`accepted` (a new message, queued), `rejected` (a new message whose recipient opted out), `replayed` (the item\'s key was used before for the same message, not created again) or `invalid` (no message; see `problem`).'),
  messageId: z.string().nullable().describe('The message of the item; null when it is invalid, or a replay of a key stored without it.'),
  problem: itemProblemSchema.nullable().describe('Why the item is invalid, with a JSON Pointer into it such as `/messages/3/recipient`; null otherwise.'),
});

const batchSchema = z.strictObject({
  id: z.string(),
  itemCount: z.int().describe('How many messages the batch held; the four counts add up to it.'),
  acceptedCount: z.int(),
  replayedCount: z.int(),
  rejectedCount: z.int(),
  invalidCount: z.int(),
  results: z.array(resultSchema).describe('One result per item, in the order of the request.'),
  createdAt: z.iso.datetime(),
});

const itemParamsSchema = z.strictObject({ id: z.string().describe('The id of the batch.') });

/** Maps the result of one item to the body the routes answer with, in camelCase; `index` is its position in the request. */
function toResultBody(
  result: BatchItemResult,
  index: number,
): z.input<typeof resultSchema> {
  if (result.outcome !== 'invalid') {
    return {
      outcome: result.outcome,
      messageId: result.messageId,
      problem: null,
    };
  }

  const item = `/${ITEMS_PROPERTY}/${index}`;

  return {
    outcome: result.outcome,
    messageId: null,
    problem: {
      type: problemType(result.code),
      title: STATUS_CODES[HttpStatus.unprocessableContent] ?? 'Error',
      status: HttpStatus.unprocessableContent,
      detail: result.detail,
      code: result.code,
      errors: [
        {
          pointer: result.field === null ? item : `${item}/${camelToSnake(result.field)}`,
          detail: result.detail,
        },
      ],
    },
  };
}

/** Maps a batch to the body the routes answer with, in camelCase. */
function toBody(batch: StoredMessageBatch): z.input<typeof batchSchema> {
  return {
    id: batch.id,
    itemCount: batch.itemCount,
    acceptedCount: batch.counts.accepted,
    replayedCount: batch.counts.replayed,
    rejectedCount: batch.counts.rejected,
    invalidCount: batch.counts.invalid,
    results: batch.results.map(toResultBody),
    createdAt: batch.createdAt.toISOString(),
  };
}

/** Registers `POST /v1/message-batches`, which sends a prepared body so a replay is the same bytes. */
function registerSubmitRoute(
  app: FastifyInstance,
  routes: RouteRegistry,
  operations: MessageBatchUseCases,
  messageTtlSeconds: number,
): void {
  const serialize = serializerFor(batchSchema);
  const respondMessage = messageResponder(messageTtlSeconds);

  routes.describe({
    method: 'POST',
    url: COLLECTION_URL,
    operationId: 'submitMessageBatch',
    summary: 'Submit up to 1000 messages for delivery at once',
    tag: TAG,
    body: submitBodySchema,
    result: batchSchema,
    statuses: { [HttpStatus.created]: 'The batch, with the outcome of every item, invalid ones included; a retry with the same key and body gets the same response, byte for byte.' },
    headers: { Location: 'The URL of the batch.' },
    requestHeaders: idempotencyKeyHeader('A key of the client\'s choosing that makes a retry of the whole batch safe, apart from the keys of single messages:'),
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
      const body = request.body as z.output<typeof submitBodySchema>;

      const { response } = await operations.submit({
        accountId: authenticatedAccountId(request),
        idempotencyKey: requireIdempotencyKey(request),
        items: body.messages.map((item) => ({
          submission: toSubmission(item),
          ...(item.idempotencyKey === undefined ? {} : { idempotencyKey: item.idempotencyKey }),
        })),
        respondMessage,
        respondBatch: (batch) => ({
          status: HttpStatus.created,
          headers: { [HttpHeader.location]: `${COLLECTION_URL}/${encodeURIComponent(batch.id)}` },
          body: serialize(toBody(batch)),
        }),
      });

      return reply.code(response.status).headers(response.headers).type(MediaType.json).send(response.body);
    },
  });
}

/**
 * Registers the batch routes: `POST /v1/message-batches` and `GET /v1/message-batches/{id}`.
 *
 * @remarks
 * A batch is a 201 whatever its items' outcomes, never a 207: each item's result says what became of
 * it, and an invalid one carries problem details whose pointer is into that item. Only a request that
 * is wrong as a whole fails: no key, a body that does not match the schema, or more than 1000 items.
 * The messages of a batch are listed with `GET /v1/messages?batch_id=`.
 *
 * @param app - Where the routes are registered.
 * @param routes - Where they are documented.
 * @param operations - The use cases behind them.
 * @param messageTtlSeconds - How long after it is due any message stops being worth sending, which bounds the `expires_at` of the message stored under an item's key.
 */
export function registerMessageBatchRoutes(
  app: FastifyInstance,
  routes: RouteRegistry,
  operations: MessageBatchUseCases,
  messageTtlSeconds: number,
): void {
  registerSubmitRoute(
    app,
    routes,
    operations,
    messageTtlSeconds,
  );

  routes.add(
    app,
    {
      method: 'GET',
      url: ITEM_URL,
      operationId: 'getMessageBatch',
      summary: 'One batch of the account, with the outcome of every item',
      tag: TAG,
      params: itemParamsSchema,
      result: batchSchema,
      statuses: { [HttpStatus.ok]: 'The batch.' },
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
}
