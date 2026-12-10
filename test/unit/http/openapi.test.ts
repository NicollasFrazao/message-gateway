import { describe, expect, it } from 'vitest';
import { testApp } from '../../support/http.js';

/** The parts of the document these tests read. */
interface Operation {
  operationId: string;
  security: unknown[];
  parameters?: {
    name: string;
    in: string;
    required: boolean;
  }[];
  requestBody?: { content: Record<string, { schema: { required: string[] } }> };
  responses: Record<string, {
    headers?: Record<string, unknown>;
    content?: Record<string, { schema: { properties: Record<string, unknown> } }>;
  }>;
}

interface Document {
  openapi: string;
  tags: { name: string }[];
  paths: Record<string, Record<string, Operation>>;
  components: {
    schemas: Record<string, { required: string[] }>;
    securitySchemes: Record<string, unknown>;
  };
}

async function fetchDocument(): Promise<Document> {
  const response = await testApp().inject({
    method: 'GET',
    url: '/v1/openapi.json',
  });

  expect(response.statusCode).toBe(200);
  expect(response.headers['content-type']).toMatch(/^application\/json/);

  return response.json<Document>();
}

/**
 * The operation at `path` and `method`.
 *
 * @throws {@link Error} When the document has none, which fails the test.
 */
function operation(
  document: Document,
  path: string,
  method: string,
): Operation {
  const found = document.paths[path]?.[method];

  if (found === undefined) {
    throw new Error(`the document has no ${method} ${path}`);
  }

  return found;
}

describe('the OpenAPI document', () => {
  it('is OpenAPI 3.1 with the Bearer scheme and the problem schema', async () => {
    const document = await fetchDocument();

    expect(document.openapi).toBe('3.1.0');

    expect(document.components.securitySchemes.apiKey).toMatchObject({
      type: 'http',
      scheme: 'bearer',
    });

    expect(document.components.schemas.Problem?.required).toContain('request_id');
  });

  it('writes properties in snake_case and keeps its own keys as OpenAPI names them', async () => {
    const document = await fetchDocument();

    const account = operation(
      document,
      '/v1/account',
      'get',
    );

    expect(account.operationId).toBe('getAccount');

    expect(Object.keys(account.responses[200]?.content?.['application/json']?.schema.properties ?? {})).toEqual([
      'id',
      'name',
      'rate_limit_per_second',
      'burst',
    ]);

    expect(operation(
      document,
      '/v1/test/strict',
      'post',
    ).requestBody?.content['application/json']?.schema.required).toEqual(['display_name']);
  });

  it('asks for a key only on the routes behind authentication', async () => {
    const document = await fetchDocument();

    expect(operation(
      document,
      '/v1/account',
      'get',
    ).security).toEqual([{ apiKey: [] }]);

    expect(operation(
      document,
      '/v1/openapi.json',
      'get',
    ).security).toEqual([]);

    expect(operation(
      document,
      '/health/live',
      'get',
    ).security).toEqual([]);
  });

  it('lists the problems each operation may answer', async () => {
    const document = await fetchDocument();

    const account = operation(
      document,
      '/v1/account',
      'get',
    );

    expect(Object.keys(account.responses)).toEqual([
      '200',
      '401',
      '404',
      '406',
      '429',
      '500',
      '503',
    ]);

    expect(Object.keys(operation(
      document,
      '/v1/test/strict',
      'post',
    ).responses)).toEqual([
      '200',
      '400',
      '401',
      '406',
      '415',
      '422',
      '429',
      '500',
      '503',
    ]);

    expect(account.responses[401]?.headers?.['WWW-Authenticate']).toBeDefined();
  });

  it('documents the provider callback: public, its headers, its statuses, and a 401 that is not about an API key', async () => {
    const document = await fetchDocument();

    const callback = operation(
      document,
      '/v1/providers/{provider}/callbacks',
      'post',
    );

    expect(callback.security).toEqual([]);

    expect(Object.keys(callback.responses)).toEqual([
      '204',
      '400',
      '401',
      '404',
      '406',
      '415',
      '422',
      '500',
    ]);

    expect(callback.responses[204]?.content).toBeUndefined();
    expect(callback.responses[204]?.headers).toBeUndefined();
    expect(callback.responses[401]?.headers).toBeUndefined();

    expect(callback.parameters?.map((parameter) => [
      parameter.name,
      parameter.in,
      parameter.required,
    ])).toEqual([
      [
        'provider',
        'path',
        true,
      ],
      [
        'X-Callback-Timestamp',
        'header',
        true,
      ],
      [
        'X-Callback-Signature',
        'header',
        true,
      ],
    ]);

    expect(callback.requestBody?.content['application/json']?.schema.required).toEqual([
      'provider_message_id',
      'status',
    ]);
  });

  it('documents path and query parameters, the conditional 304 and a 204 without a body', async () => {
    const document = await fetchDocument();

    const list = operation(
      document,
      '/v1/opt-outs',
      'get',
    );

    expect(list.parameters?.map((parameter) => [
      parameter.name,
      parameter.in,
      parameter.required,
    ])).toEqual([
      [
        'limit',
        'query',
        false,
      ],
      [
        'cursor',
        'query',
        false,
      ],
      [
        'channel',
        'query',
        false,
      ],
      [
        'If-None-Match',
        'header',
        false,
      ],
    ]);

    expect(Object.keys(list.responses)).toEqual([
      '200',
      '304',
      '401',
      '406',
      '422',
      '429',
      '500',
      '503',
    ]);

    expect(Object.keys(list.responses[200]?.headers ?? {})).toEqual([
      'Link',
      'ETag',
      'RateLimit-Policy',
      'RateLimit',
    ]);

    expect(Object.keys(list.responses[304]?.headers ?? {})).toEqual([
      'ETag',
      'RateLimit-Policy',
      'RateLimit',
    ]);

    expect(list.responses[304]?.content).toBeUndefined();

    const remove = operation(
      document,
      '/v1/opt-outs/{id}',
      'delete',
    );

    expect(remove.parameters).toEqual([
      expect.objectContaining({
        name: 'id',
        in: 'path',
        required: true,
      }),
    ]);

    expect(remove.responses[204]).toMatchObject({ description: 'The opt-out is deleted.' });
    expect(remove.responses[204]?.content).toBeUndefined();
  });

  it('documents a strong ETag: the ETag of a 200, and If-None-Match and the 304 of a GET', async () => {
    const document = await fetchDocument();

    const read = operation(
      document,
      '/v1/test/versioned',
      'get',
    );

    expect(read.parameters?.map((parameter) => [
      parameter.name,
      parameter.in,
      parameter.required,
    ])).toEqual([
      [
        'If-None-Match',
        'header',
        false,
      ],
    ]);

    expect(read.responses[200]?.headers?.ETag).toMatchObject({ description: expect.stringMatching(/^The strong entity tag/u) as string });
    expect(Object.keys(read.responses[304]?.headers ?? {})).toContain('ETag');

    const update = operation(
      document,
      '/v1/test/versioned',
      'patch',
    );

    expect(update.responses[200]?.headers?.ETag).toMatchObject({ description: expect.stringMatching(/^The strong entity tag/u) as string });
    expect(update.responses[304]).toBeUndefined();
    expect(update.parameters?.map((parameter) => parameter.name)).not.toContain('If-None-Match');
    expect(document.tags.map((tag) => tag.name)).toContain('webhooks');
  });

  it('documents a route that requires If-Match: the required header, the 412 and the 428', async () => {
    const document = await fetchDocument();

    const update = operation(
      document,
      '/v1/test/versioned',
      'patch',
    );

    expect(update.parameters).toEqual([
      expect.objectContaining({
        name: 'If-Match',
        in: 'header',
        required: true,
      }),
    ]);

    expect(Object.keys(update.responses)).toEqual(expect.arrayContaining([
      '412',
      '428',
    ]));

    const read = operation(
      document,
      '/v1/test/versioned',
      'get',
    );

    expect(Object.keys(read.responses)).not.toContain('412');
    expect(Object.keys(read.responses)).not.toContain('428');
  });

  it('documents the webhooks: the Location of a create, the required If-Match of a delete and the 201 of a rotation', async () => {
    const document = await fetchDocument();

    const create = operation(
      document,
      '/v1/webhooks',
      'post',
    );

    expect(create.responses[201]?.headers?.Location).toMatchObject({ description: 'The URL of the webhook.' });

    const remove = operation(
      document,
      '/v1/webhooks/{id}',
      'delete',
    );

    expect(remove.parameters).toContainEqual(expect.objectContaining({
      name: 'If-Match',
      in: 'header',
      required: true,
    }));

    expect(Object.keys(remove.responses)).toEqual(expect.arrayContaining([
      '204',
      '404',
      '412',
      '428',
    ]));

    const rotate = operation(
      document,
      '/v1/webhooks/{id}/secret-rotations',
      'post',
    );

    expect(Object.keys(rotate.responses)).toContain('201');
    expect(Object.keys(rotate.responses)).not.toContain('200');
  });

  it('documents the body media types of a route: Merge Patch where listed, JSON otherwise', async () => {
    const document = await fetchDocument();

    const update = operation(
      document,
      '/v1/test/versioned',
      'patch',
    );

    expect(Object.keys(update.requestBody?.content ?? {})).toEqual(['application/merge-patch+json']);

    const strict = operation(
      document,
      '/v1/test/strict',
      'post',
    );

    expect(Object.keys(strict.requestBody?.content ?? {})).toEqual(['application/json']);
  });

  it('documents the Idempotency-Key, the Location of a submission and the Retry-After of a 409', async () => {
    const document = await fetchDocument();

    const submit = operation(
      document,
      '/v1/messages',
      'post',
    );

    expect(submit.parameters).toEqual([
      expect.objectContaining({
        name: 'Idempotency-Key',
        in: 'header',
        required: true,
        schema: {
          type: 'string',
          minLength: 1,
          maxLength: 255,
        },
      }),
    ]);

    expect(Object.keys(submit.responses)).toEqual([
      '201',
      '400',
      '401',
      '406',
      '409',
      '415',
      '422',
      '429',
      '500',
      '503',
    ]);

    expect(Object.keys(submit.responses[201]?.headers ?? {})).toContain('Location');
    expect(Object.keys(submit.responses[409]?.headers ?? {})).toContain('Retry-After');
  });

  it('documents the rate limits: 429 and 503 with Retry-After, and the RateLimit headers on authenticated responses only', async () => {
    const document = await fetchDocument();

    const account = operation(
      document,
      '/v1/account',
      'get',
    );

    expect(Object.keys(account.responses[200]?.headers ?? {})).toEqual([
      'RateLimit-Policy',
      'RateLimit',
    ]);

    expect(Object.keys(account.responses[404]?.headers ?? {})).toEqual([
      'RateLimit-Policy',
      'RateLimit',
    ]);

    expect(Object.keys(account.responses[429]?.headers ?? {})).toEqual([
      'Retry-After',
      'RateLimit-Policy',
      'RateLimit',
    ]);

    expect(Object.keys(account.responses[503]?.headers ?? {})).toEqual(['Retry-After']);
    expect(account.responses[401]?.headers).not.toHaveProperty('RateLimit');

    for (const path of [
      '/v1/openapi.json',
      '/health/live',
      '/health/ready',
    ]) {
      const unauthenticated = operation(
        document,
        path,
        'get',
      );

      expect(Object.keys(unauthenticated.responses)).not.toContain('429');

      for (const response of Object.values(unauthenticated.responses)) {
        expect(response.headers ?? {}).not.toHaveProperty('RateLimit');
        expect(response.headers ?? {}).not.toHaveProperty('Retry-After');
      }
    }
  });

  it('documents the 503 of a lagging queue, with Retry-After and the RateLimit headers, on the submissions only', async () => {
    const document = await fetchDocument();

    for (const path of [
      '/v1/messages',
      '/v1/message-batches',
      '/v1/opt-outs',
    ]) {
      const submit = operation(
        document,
        path,
        'post',
      );

      const unavailable = submit.responses[503];

      expect(Object.keys(unavailable?.headers ?? {})).toEqual([
        'Retry-After',
        'RateLimit-Policy',
        'RateLimit',
      ]);

      expect(unavailable?.headers?.['Retry-After']).toMatchObject({ description: expect.stringContaining('queue_lagging') as unknown });
    }

    const list = operation(
      document,
      '/v1/messages',
      'get',
    );

    expect(Object.keys(list.responses[503]?.headers ?? {})).toEqual(['Retry-After']);
    expect(JSON.stringify(list.responses[503]?.headers)).not.toContain('queue_lagging');
  });

  it('keeps the free-form maps of a message as maps of strings, without renaming their keys', async () => {
    const document = await fetchDocument();

    const read = operation(
      document,
      '/v1/messages/{id}',
      'get',
    );

    const properties = read.responses[200]?.content?.['application/json']?.schema.properties ?? {};

    expect(Object.keys(properties)).toContain('scheduled_at');

    expect(properties.metadata).toMatchObject({
      type: 'object',
      additionalProperties: { type: 'string' },
    });
  });
});
