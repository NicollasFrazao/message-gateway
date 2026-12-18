// Writes the OpenAPI document the API serves at /v1/openapi.json to the file
// named on the command line, so `npm run lint:openapi` can lint it without a
// database or a running server. The dependencies are stand-ins: the document
// depends only on the routes, never on what the handlers would answer.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { buildApp } from '../src/http/app.js';

const NOT_CALLED = 'the OpenAPI dump never calls the handlers';

const [output] = process.argv.slice(2);

if (output === undefined) {
  console.error('usage: tsx scripts/openapi-dump.ts <output.json>');
  process.exit(1);
}

const app = buildApp({
  authenticator: { authenticate: () => Promise.reject(new Error(NOT_CALLED)) },
  rateLimits: {
    limiter: { consume: () => Promise.reject(new Error(NOT_CALLED)) },
    metrics: { increment: () => undefined },
    ipPolicy: {
      perSecond: 1,
      burst: 1,
    },
    failClosed: false,
  },
  backpressure: {
    queueStats: { snapshot: () => Promise.reject(new Error(NOT_CALLED)) },
    maxQueueLagSeconds: 1,
  },
  getAccount: () => Promise.reject(new Error(NOT_CALLED)),
  optOuts: {
    create: () => Promise.reject(new Error(NOT_CALLED)),
    get: () => Promise.reject(new Error(NOT_CALLED)),
    list: () => Promise.reject(new Error(NOT_CALLED)),
    delete: () => Promise.reject(new Error(NOT_CALLED)),
  },
  messages: {
    submit: () => Promise.reject(new Error(NOT_CALLED)),
    get: () => Promise.reject(new Error(NOT_CALLED)),
    listEvents: () => Promise.reject(new Error(NOT_CALLED)),
    list: () => Promise.reject(new Error(NOT_CALLED)),
  },
  messageTtlSeconds: 1,
  batches: {
    submit: () => Promise.reject(new Error(NOT_CALLED)),
    get: () => Promise.reject(new Error(NOT_CALLED)),
  },
  providerCallbacks: {
    verify: () => {
      throw new Error(NOT_CALLED);
    },
    receive: () => Promise.reject(new Error(NOT_CALLED)),
  },
  webhooks: {
    create: () => Promise.reject(new Error(NOT_CALLED)),
    get: () => Promise.reject(new Error(NOT_CALLED)),
    list: () => Promise.reject(new Error(NOT_CALLED)),
    update: () => Promise.reject(new Error(NOT_CALLED)),
    delete: () => Promise.reject(new Error(NOT_CALLED)),
    rotateSecret: () => Promise.reject(new Error(NOT_CALLED)),
  },
  webhookDeliveries: {
    list: () => Promise.reject(new Error(NOT_CALLED)),
    get: () => Promise.reject(new Error(NOT_CALLED)),
    attempt: () => Promise.reject(new Error(NOT_CALLED)),
  },
  digest: () => new Uint8Array(),
  probes: {},
  requestIds: { next: () => 'openapi-dump' },
});

try {
  const response = await app.inject({
    method: 'GET',
    url: '/v1/openapi.json',
  });

  await mkdir(
    dirname(output),
    { recursive: true },
  );

  await writeFile(
    output,
    `${JSON.stringify(
      response.json(),
      null,
      2,
    )}\n`,
  );

  console.log(`wrote ${output}`);
} finally {
  await app.close();
}
