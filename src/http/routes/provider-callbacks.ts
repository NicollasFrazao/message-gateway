import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ProviderCallbackUseCases, SignedCallback } from '../../application/provider-callbacks.js';
import { PROVIDER_MESSAGE_ID_MAX_LENGTH } from '../../domain/message.js';
import { HttpHeader, HttpStatus } from '../http-constants.js';
import type { RouteRegistry } from '../openapi.js';
import { rawBodyOf } from '../validation.js';

/** The longest failure reason a provider may report. */
const REASON_MAX_LENGTH = 200;

const paramsSchema = z.strictObject({ provider: z.string().describe('The name of the provider, as `PROVIDERS` lists it, such as `sms_primary`.') });

const bodySchema = z.strictObject({
  providerMessageId: z.string().min(1).max(PROVIDER_MESSAGE_ID_MAX_LENGTH).describe('The id the provider gave the message when it accepted it.'),
  status: z.enum([
    'delivered',
    'failed',
  ]).describe('What became of the message: delivered to the recipient, or failed for good.'),
  reason: z.string().min(1).max(REASON_MAX_LENGTH).optional().describe('Why the message failed; `provider_reported_failure` when left out. Ignored for `delivered`.'),
});

/** Returns a header's value, or `undefined` when it is absent or sent more than once. */
function singleHeader(
  request: FastifyRequest,
  name: string,
): string | undefined {
  const value = request.headers[name];

  return typeof value === 'string' ? value : undefined;
}

/** Reads the parts of a callback its signature covers, before anything in it is validated. */
function signedCallbackOf(request: FastifyRequest): SignedCallback {
  return {
    provider: (request.params as { provider: string }).provider,
    timestamp: singleHeader(
      request,
      HttpHeader.callbackTimestamp,
    ),
    signature: singleHeader(
      request,
      HttpHeader.callbackSignature,
    ),
    rawBody: rawBodyOf(request) ?? '',
  };
}

/**
 * Registers `POST /v1/providers/{provider}/callbacks`, where providers report what became of the
 * messages they accepted.
 *
 * @remarks
 * Public: a provider holds no API key, so the route is outside the key, the rate limits and the
 * backpressure, and the signature authenticates it instead. The signature is checked before the body
 * is validated, so a forged callback learns nothing from a 422.
 */
export function registerProviderCallbackRoutes(
  app: FastifyInstance,
  routes: RouteRegistry,
  callbacks: ProviderCallbackUseCases,
): void {
  routes.add(
    app,
    {
      method: 'POST',
      url: '/v1/providers/:provider/callbacks',
      operationId: 'receiveProviderCallback',
      summary: 'Report the delivery status of a message, as its provider',
      tag: 'providers',
      isPublic: true,
      params: paramsSchema,
      body: bodySchema,
      statuses: { [HttpStatus.noContent]: 'The report is applied, or changed nothing: the message was not `sent`, or no message has this provider message id.' },
      requestHeaders: {
        'X-Callback-Timestamp': {
          description: 'When the provider sent the callback, in Unix seconds; refused when further from now than the tolerance, in either direction.',
          required: true,
          schema: {
            type: 'string',
            pattern: String.raw`^\d+$`,
          },
        },
        'X-Callback-Signature': {
          description: 'The HMAC-SHA256 of `<timestamp>.<raw body>` under the provider\'s callback secret, as `sha256=<hex>`.',
          required: true,
          schema: {
            type: 'string',
            pattern: '^sha256=[0-9a-f]{64}$',
          },
        },
      },
      problems: [
        HttpStatus.unauthorized,
        HttpStatus.notFound,
      ],
      problemHeaders: { [HttpStatus.unauthorized]: {} },
      preValidation: async (request) => {
        callbacks.verify(signedCallbackOf(request));

        return Promise.resolve();
      },
      handler: async ({
        request,
        body,
      }) => {
        await callbacks.receive({
          ...signedCallbackOf(request),
          report: {
            providerMessageId: body.providerMessageId,
            status: body.status,
            ...(body.reason === undefined ? {} : { reason: body.reason }),
          },
        });

        return {
          status: HttpStatus.noContent,
          body: undefined,
        };
      },
    },
  );
}
