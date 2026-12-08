import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach } from 'vitest';
import { z } from 'zod';
import { ApplicationError } from '../../src/application/errors.js';
import { messageBatchUseCases } from '../../src/application/message-batches.js';
import { messageUseCases } from '../../src/application/messages.js';
import { optOutUseCases } from '../../src/application/opt-outs.js';
import { Account } from '../../src/domain/account.js';
import { InvalidRecipientError } from '../../src/domain/errors.js';
import { buildApp, type AppDependencies } from '../../src/http/app.js';
import type { RouteRegistry } from '../../src/http/openapi.js';
import type { Probe } from '../../src/http/routes/health.js';
import { FakeClock, sequentialIds } from './fakes.js';
import { InMemoryOptOutRepository } from './in-memory-repositories.js';
import { InMemorySubmissionUnitOfWork } from './in-memory-submission.js';

/** The key the fake authenticator accepts. */
export const GOOD_KEY = `mgw_${'G'.repeat(43)}`;

/** The account the fake authenticator gives for {@link GOOD_KEY}. */
export const ACCOUNT_ID = 'acct_unit';

/** `Authorization` for {@link GOOD_KEY}. */
export const AUTHORIZED = { authorization: `Bearer ${GOOD_KEY}` };

/**
 * Test-only routes that exercise the conventions every route inherits: a strict body, a domain
 * refusal, an unexpected error, and a response with a field its schema does not list.
 */
function mountTestRoutes(
  app: FastifyInstance,
  routes: RouteRegistry,
): void {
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
}

/** The app over fakes, with the test-only routes mounted; closed after the test. */
export function testApp(options: TestAppOptions = {}): FastifyInstance {
  const optOuts = new InMemoryOptOutRepository();
  const unitOfWork = options.unitOfWork ?? new InMemorySubmissionUnitOfWork({ optOuts });

  const app = buildApp({
    authenticator: {
      authenticate: options.authenticate ?? ((key) => (key === GOOD_KEY
        ? Promise.resolve(ACCOUNT_ID)
        : Promise.reject(new ApplicationError(
            'unauthenticated',
            'a valid API key is required',
          )))),
    },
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
      ids: sequentialIds('msg'),
    }),
    batches: messageBatchUseCases({
      unitOfWork,
      batches: unitOfWork.stores.batches,
      clock: new FakeClock(),
      ids: sequentialIds('batch'),
    }),
    digest: (text) => createHash('sha256').update(text).digest(),
    probes: options.probes ?? { database: () => Promise.resolve() },
    requestIds: sequentialIds('req'),
    extraRoutes: mountTestRoutes,
  });

  apps.push(app);

  return app;
}
