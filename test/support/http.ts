import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach } from 'vitest';
import { z } from 'zod';
import { ApplicationError, type ApplicationErrorCode } from '../../src/application/errors.js';
import { messageBatchUseCases } from '../../src/application/message-batches.js';
import { messageUseCases } from '../../src/application/messages.js';
import { optOutUseCases } from '../../src/application/opt-outs.js';
import { providerCallbackUseCases } from '../../src/application/provider-callbacks.js';
import type { Clock, Metrics, QueueStats, RateLimiter } from '../../src/application/ports.js';
import { webhookDeliveryUseCases } from '../../src/application/webhook-deliveries.js';
import { webhookUseCases } from '../../src/application/webhooks.js';
import { Account, type RateLimit } from '../../src/domain/account.js';
import { InvalidRecipientError } from '../../src/domain/errors.js';
import { buildApp, type AppDependencies } from '../../src/http/app.js';
import { expectedVersionsOf, strongEtag } from '../../src/http/etag.js';
import { MediaType } from '../../src/http/http-constants.js';
import type { RouteRegistry } from '../../src/http/openapi.js';
import type { Probe } from '../../src/http/routes/health.js';
import { rawBodyOf } from '../../src/http/validation.js';
import { hmacCallbackSignatures } from '../../src/infrastructure/hmac-callback-signatures.js';
import { FakeClock, fakeDestinationGuard, predictableKeys, sequentialIds, testWebhookFanOut } from './fakes.js';
import { InMemoryDeliveryUnitOfWork } from './in-memory-delivery.js';
import { InMemoryRateLimiter } from './in-memory-rate-limiter.js';
import { InMemoryOptOutRepository, InMemoryWebhookRepository } from './in-memory-repositories.js';
import { InMemorySubmissionUnitOfWork } from './in-memory-submission.js';
import { InMemoryWebhookDeliveries } from './in-memory-webhook-deliveries.js';
import { InMemoryWebhookDeliveryRepository } from './in-memory-webhook-delivery-repository.js';

/** The key the fake authenticator accepts. */
export const GOOD_KEY = `mgw_${'G'.repeat(43)}`;

/** The account the fake authenticator gives for {@link GOOD_KEY}. */
export const ACCOUNT_ID = 'acct_unit';

/** A policy no unit test exhausts, so a test that is not about the rate limits never meets one. */
export const UNLIMITED: RateLimit = {
  perSecond: 100_000,
  burst: 100_000,
};

/** The callback secret of {@link SIGNED_PROVIDER}. */
export const CALLBACK_SECRET = 'unit-callback-secret-of-32-chars-at-least';

/** A provider configured with {@link CALLBACK_SECRET}. */
export const SIGNED_PROVIDER = 'sms_primary';

/** A provider configured without a callback secret, whose callbacks are all refused. */
export const UNSIGNED_PROVIDER = 'sms_backup';

/** `Authorization` for {@link GOOD_KEY}. */
export const AUTHORIZED = { authorization: `Bearer ${GOOD_KEY}` };

/** The version of the resource behind the test-only versioned routes. */
export const TEST_VERSION = 3;

/**
 * Test-only routes of a versioned resource, as the webhooks have: a `GET` with its strong `ETag`, and a
 * Merge Patch that requires `If-Match` and echoes the raw body it was sent.
 */
function mountVersionedTestRoutes(
  app: FastifyInstance,
  routes: RouteRegistry,
): void {
  routes.add(
    app,
    {
      method: 'GET',
      url: '/v1/test/versioned',
      operationId: 'testReadVersioned',
      summary: 'Reads a versioned resource',
      tag: 'webhooks',
      strongEtag: true,
      result: z.strictObject({ version: z.int() }),
      statuses: { 200: 'The resource.' },
      handler: async () => Promise.resolve({
        status: 200,
        body: { version: TEST_VERSION },
        headers: { etag: strongEtag(TEST_VERSION) },
      }),
    },
  );

  routes.add(
    app,
    {
      method: 'PATCH',
      url: '/v1/test/versioned',
      operationId: 'testUpdateVersioned',
      summary: 'Changes a versioned resource',
      tag: 'webhooks',
      strongEtag: true,
      requiresIfMatch: true,
      bodyMediaTypes: [MediaType.mergePatch],
      body: z.strictObject({ displayName: z.string().optional() }),
      result: z.strictObject({
        version: z.int(),
        rawBody: z.string().nullable(),
      }),
      statuses: { 200: 'The resource, changed.' },
      handler: async ({ request }) => {
        const expected = expectedVersionsOf(request.headers['if-match']);

        if (
          expected !== 'any'
          && !expected.includes(TEST_VERSION)
        ) {
          throw new ApplicationError(
            'precondition_failed',
            'the resource has another version',
          );
        }

        return Promise.resolve({
          status: 200,
          body: {
            version: TEST_VERSION + 1,
            rawBody: rawBodyOf(request) ?? null,
          },
          headers: { etag: strongEtag(TEST_VERSION + 1) },
        });
      },
    },
  );

  routes.add(
    app,
    {
      method: 'GET',
      url: '/v1/test/application-errors/:code',
      operationId: 'testApplicationError',
      summary: 'Refuses with the application error of a code',
      tag: 'meta',
      params: z.strictObject({ code: z.string() }),
      result: z.strictObject({}),
      statuses: { 200: 'Never.' },
      handler: async ({ params }) => Promise.reject(new ApplicationError(
        params.code as ApplicationErrorCode,
        'refused',
      )),
    },
  );
}

/**
 * Test-only routes that exercise the conventions every route inherits: a strict body, a domain
 * refusal, an unexpected error, and a response with a field its schema does not list.
 */
function mountTestRoutes(
  app: FastifyInstance,
  routes: RouteRegistry,
): void {
  mountVersionedTestRoutes(
    app,
    routes,
  );

  routes.add(
    app,
    {
      method: 'POST',
      url: '/v1/test/strict',
      operationId: 'testStrict',
      summary: 'Echoes a strict body',
      tag: 'meta',
      body: z.strictObject({
        displayName: z.string().min(1),
        items: z.array(z.strictObject({ itemCount: z.int() })).optional(),
      }),
      result: z.strictObject({
        displayName: z.string(),
        itemTotal: z.int(),
      }),
      statuses: { 200: 'The body, read back.' },
      handler: async ({ body }) => Promise.resolve({
        status: 200,
        body: {
          displayName: body.displayName,
          itemTotal: (body.items ?? []).reduce(
            (
              total,
              item,
            ) => total + item.itemCount,
            0,
          ),
        },
      }),
    },
  );

  routes.add(
    app,
    {
      method: 'POST',
      url: '/v1/test/domain-error',
      operationId: 'testDomainError',
      summary: 'Refuses with a domain error',
      tag: 'meta',
      body: z.strictObject({}),
      result: z.strictObject({}),
      statuses: { 200: 'Never.' },
      handler: () => Promise.reject(new InvalidRecipientError('not a phone number')),
    },
  );

  routes.add(
    app,
    {
      method: 'GET',
      url: '/v1/test/boom',
      operationId: 'testBoom',
      summary: 'Fails unexpectedly',
      tag: 'meta',
      result: z.strictObject({}),
      statuses: { 200: 'Never.' },
      handler: () => Promise.reject(new Error('password authentication failed for user "gateway"')),
    },
  );

  routes.add(
    app,
    {
      method: 'GET',
      url: '/v1/test/leak',
      operationId: 'testLeak',
      summary: 'Returns a field its schema does not list',
      tag: 'meta',
      result: z.strictObject({ name: z.string() }),
      statuses: { 200: 'Never.' },
      handler: async () => Promise.resolve({
        status: 200,
        body: {
          name: 'Acme',
          secret: 'x',
        } as { name: string },
      }),
    },
  );
}

const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** What a unit test may replace in the app. */
interface TestAppOptions {
  probes?: Record<string, Probe>;
  authenticate?: AppDependencies['authenticator']['authenticate'];
  /** The unit of work submissions run in; a new one over empty stores when left out. */
  unitOfWork?: InMemorySubmissionUnitOfWork;
  /** The rate limit of the account behind {@link GOOD_KEY}; {@link UNLIMITED} when left out. */
  accountRateLimit?: RateLimit;
  /** The bucket of each client IP; {@link UNLIMITED} when left out. */
  ipPolicy?: RateLimit;
  /** The token buckets; in memory, over a clock that stands still, when left out. */
  limiter?: RateLimiter;
  /** Where the unavailability of the limiter is counted; nowhere when left out. */
  metrics?: Metrics;
  /** Whether the app refuses requests while the limiter is unavailable. */
  failClosed?: boolean;
  /** Fastify's logger setting, so a test can read what the app logs. */
  logger?: AppDependencies['logger'];
  /** Whether the client IP is read from `X-Forwarded-For`. */
  trustProxy?: boolean;
  /** How far behind the outbox is; an empty outbox when left out. */
  queueStats?: QueueStats;
  /** How old the oldest due outbox row may get before submissions are refused; 60 when left out. */
  maxQueueLagSeconds?: number;
  /** The messages provider callbacks change; an empty store when left out. */
  deliveries?: InMemoryDeliveryUnitOfWork;
  /** The clock provider callbacks are checked and applied at; one that stands still when left out. */
  callbackClock?: Clock;
  /** The global deadline, which bounds each message's `expires_at`; a day when left out. */
  messageTtlSeconds?: number;
}

/** The app over fakes, with the test-only routes mounted; closed after the test. */
export function testApp(options: TestAppOptions = {}): FastifyInstance {
  const optOuts = new InMemoryOptOutRepository();
  const unitOfWork = options.unitOfWork ?? new InMemorySubmissionUnitOfWork({ optOuts });
  const webhooks = new InMemoryWebhookRepository();

  const app = buildApp({
    authenticator: {
      authenticate: options.authenticate ?? ((key) => (key === GOOD_KEY
        ? Promise.resolve({
            accountId: ACCOUNT_ID,
            rateLimit: options.accountRateLimit ?? UNLIMITED,
          })
        : Promise.reject(new ApplicationError(
            'unauthenticated',
            'a valid API key is required',
          )))),
    },
    rateLimits: {
      limiter: options.limiter ?? new InMemoryRateLimiter(new FakeClock()),
      metrics: options.metrics ?? { increment: () => undefined },
      ipPolicy: options.ipPolicy ?? UNLIMITED,
      failClosed: options.failClosed ?? false,
    },
    backpressure: {
      queueStats: options.queueStats ?? {
        snapshot: () => Promise.resolve({
          pending: 0,
          oldestPendingAgeSeconds: 0,
        }),
      },
      maxQueueLagSeconds: options.maxQueueLagSeconds ?? 60,
    },
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.trustProxy === undefined ? {} : { trustProxy: options.trustProxy }),
    getAccount: (accountId) => Promise.resolve(Account.create({
      id: accountId,
      name: 'Unit Ltd',
      rateLimit: {
        perSecond: 3,
        burst: 6,
      },
    })),
    optOuts: optOutUseCases({
      optOuts,
      clock: new FakeClock(),
      ids: sequentialIds('opt'),
    }),
    messages: messageUseCases({
      unitOfWork,
      messages: unitOfWork.stores.messages,
      clock: new FakeClock(),
      ...testWebhookFanOut(),
      ids: sequentialIds('msg'),
      webhooks,
    }),
    messageTtlSeconds: options.messageTtlSeconds ?? 86_400,
    batches: messageBatchUseCases({
      unitOfWork,
      batches: unitOfWork.stores.batches,
      clock: new FakeClock(),
      ...testWebhookFanOut(),
      ids: sequentialIds('batch'),
      webhooks,
    }),
    providerCallbacks: providerCallbackUseCases({
      unitOfWork: options.deliveries ?? new InMemoryDeliveryUnitOfWork(),
      signatures: hmacCallbackSignatures,
      clock: options.callbackClock ?? new FakeClock(),
      callbackSecrets: new Map([
        [
          SIGNED_PROVIDER,
          CALLBACK_SECRET,
        ],
        [
          UNSIGNED_PROVIDER,
          null,
        ],
      ]),
      timestampToleranceSeconds: 300,
      ...testWebhookFanOut('callback'),
    }),
    webhooks: webhookUseCases({
      webhooks,
      guard: fakeDestinationGuard(),
      clock: new FakeClock(),
      ids: sequentialIds('wh'),
      keys: predictableKeys(),
      urlRules: { allowLocalhost: false },
    }),
    webhookDeliveries: webhookDeliveryUseCases({
      webhooks,
      deliveries: new InMemoryWebhookDeliveryRepository(
        new InMemoryWebhookDeliveries(),
        webhooks,
      ),
      clock: new FakeClock(),
    }),
    digest: (text) => createHash('sha256').update(text).digest(),
    probes: options.probes ?? { database: () => Promise.resolve() },
    requestIds: sequentialIds('req'),
    extraRoutes: mountTestRoutes,
  });

  apps.push(app);

  return app;
}
