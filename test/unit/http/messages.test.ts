import { describe, expect, it, vi } from 'vitest';
import { ApplicationError } from '../../../src/application/errors.js';
import { representationSourceOf, webhookPayload } from '../../../src/application/message-representation.js';
import { AUTHORIZED, GOOD_KEY, testApp, UNLIMITED } from '../../support/http.js';
import { InMemoryMessageRepository, InMemorySubmissionUnitOfWork } from '../../support/in-memory-submission.js';

const OTHER_KEY = `mgw_${'O'.repeat(43)}`;

const SMS = {
  channel: 'sms',
  recipient: '+55 11 98765-4321',
  content: { text: 'Your code is 1234' },
  metadata: {
    orderId: 'A-1',
    'Customer-Ref': 'c 42',
  },
};

/** An app whose authenticator knows two keys, of two accounts. */
function twoAccountApp(unitOfWork?: InMemorySubmissionUnitOfWork) {
  return testApp({
    authenticate: (key) => {
      if (key === GOOD_KEY) {
        return Promise.resolve({
          accountId: 'acct_unit',
          rateLimit: UNLIMITED,
        });
      }

      if (key === OTHER_KEY) {
        return Promise.resolve({
          accountId: 'acct_other',
          rateLimit: UNLIMITED,
        });
      }

      return Promise.reject(new ApplicationError(
        'unauthenticated',
        'a valid API key is required',
      ));
    },
    ...(unitOfWork === undefined ? {} : { unitOfWork }),
  });
}

describe('POST /v1/messages', () => {
  it('answers 201 with the message, its Location, and the free-form keys as written', async () => {
    const response = await testApp().inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'key-1',
      },
      payload: SMS,
    });

    expect(response.statusCode).toBe(201);
    expect(response.headers.location).toBe('/v1/messages/msg-1');
    expect(response.headers['content-type']).toMatch(/^application\/json/);

    expect(response.json()).toMatchObject({
      id: 'msg-1',
      status: 'queued',
      channel: 'sms',
      recipient: '+5511987654321',
      content: {
        text: 'Your code is 1234',
        encoding: 'gsm7',
        segments: 1,
      },
      metadata: SMS.metadata,
      scheduled_at: null,
      attempts: 0,
      events: [
        { type: 'accepted' },
        { type: 'queued' },
      ],
    });
  });

  it('keeps push data keys and reads an e-mail with HTML and a schedule', async () => {
    const app = testApp();

    const push = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'push',
      },
      payload: {
        channel: 'push',
        recipient: 'd'.repeat(64),
        content: {
          title: 'Hi',
          body: 'There',
          data: {
            deepLink: 'app://orders/1',
            snake_key: 'kept',
          },
        },
      },
    });

    expect(push.json()).toMatchObject({
      content: {
        data: {
          deepLink: 'app://orders/1',
          snake_key: 'kept',
        },
      },
      metadata: {},
    });

    const email = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'email',
      },
      payload: {
        channel: 'email',
        recipient: 'jane@example.com',
        content: {
          subject: 'Hello',
          text: 'Hi',
          html: '<p>Hi</p>',
        },
        scheduled_at: '2026-12-08T09:30:00-03:00',
      },
    });

    expect(email.json()).toMatchObject({
      content: { html: '<p>Hi</p>' },
      scheduled_at: '2026-12-08T12:30:00.000Z',
    });
  });

  it('answers a retry with the same bytes, status and Location', async () => {
    const app = testApp();

    const send = () => app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'retry',
      },
      payload: SMS,
    });

    const first = await send();
    const second = await send();

    expect(second.statusCode).toBe(201);
    expect(second.headers.location).toBe(first.headers.location);
    expect(second.body).toBe(first.body);
  });

  it.each([
    {
      name: 'no Idempotency-Key',
      headers: {},
      payload: SMS,
      status: 400,
      code: 'idempotency_key_missing',
    },
    {
      name: 'an Idempotency-Key of 256 characters',
      headers: { 'idempotency-key': 'k'.repeat(256) },
      payload: SMS,
      status: 422,
      code: 'invalid_idempotency_key',
    },
    {
      name: 'a recipient that does not parse',
      headers: { 'idempotency-key': 'bad-recipient' },
      payload: {
        ...SMS,
        recipient: 'nobody',
      },
      status: 422,
      code: 'invalid_recipient',
    },
  ])('refuses $name', async ({
    headers,
    payload,
    status,
    code,
  }) => {
    const response = await testApp().inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        ...AUTHORIZED,
        ...headers,
      },
      payload,
    });

    expect(response.statusCode).toBe(status);
    expect(response.json()).toMatchObject({ code });
  });

  it.each([
    '/v1/messages',
    '/v1/message-batches',
  ])('refuses a Merge Patch body to POST %s with 415', async (url) => {
    const response = await testApp().inject({
      method: 'POST',
      url,
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'merge-patch',
        'content-type': 'application/merge-patch+json',
      },
      payload: JSON.stringify(url === '/v1/messages' ? SMS : { messages: [SMS] }),
    });

    expect(response.statusCode).toBe(415);
    expect(response.json()).toMatchObject({ code: 'unsupported_media_type' });
  });

  it('refuses the same key with another body with 422 idempotency_key_reused', async () => {
    const app = testApp();

    await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'reused',
      },
      payload: SMS,
    });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'reused',
      },
      payload: {
        ...SMS,
        content: { text: 'Something else' },
      },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: 'idempotency_key_reused' });
  });

  it('answers 409 with Retry-After while another request holds the key', async () => {
    const unitOfWork = new InMemorySubmissionUnitOfWork();
    const app = twoAccountApp(unitOfWork);

    const response = await unitOfWork.run(async (scope) => {
      await scope.idempotency.tryLock(
        'acct_unit',
        'busy',
      );

      return app.inject({
        method: 'POST',
        url: '/v1/messages',
        headers: {
          ...AUTHORIZED,
          'idempotency-key': 'busy',
        },
        payload: SMS,
      });
    });

    expect(response.statusCode).toBe(409);
    expect(response.headers['retry-after']).toBe('1');
    expect(response.json()).toMatchObject({ code: 'idempotency_key_in_flight' });
  });

  it('points at an unknown property, a camelCase one, and a metadata value by its own key', async () => {
    const response = await testApp().inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'strict',
      },
      payload: {
        ...SMS,
        scheduledAt: '2026-12-08T09:30:00Z',
        content: {
          text: 'Hi',
          subject: 'not for an SMS',
        },
        metadata: { orderId: 7 },
      },
    });

    expect(response.statusCode).toBe(422);

    expect(response.json<{ errors: { pointer: string }[] }>().errors.map((error) => error.pointer)).toEqual([
      '/content/subject',
      '/metadata/orderId',
      '/scheduledAt',
    ]);
  });
});

describe('POST /v1/messages with webhook_ids', () => {
  /** Registers a webhook for the account of the good key; the in-memory ids are `wh-1`, `wh-2`, …. */
  async function registerWebhook(app: ReturnType<typeof testApp>): Promise<string> {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/webhooks',
      headers: AUTHORIZED,
      payload: { url: 'https://hooks.example.com/a' },
    });

    return response.json<{ id: string }>().id;
  }

  it('echoes the ids in the 201 and in GET, and null without them', async () => {
    const app = testApp();
    const id = await registerWebhook(app);

    const named = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'named',
      },
      payload: {
        ...SMS,
        webhook_ids: [id],
      },
    });

    expect(named.statusCode).toBe(201);
    expect(named.json()).toMatchObject({ webhook_ids: [id] });

    const read = await app.inject({
      method: 'GET',
      url: String(named.headers.location),
      headers: AUTHORIZED,
    });

    expect(read.json()).toMatchObject({ webhook_ids: [id] });

    const unnamed = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'unnamed',
      },
      payload: SMS,
    });

    expect(unnamed.json()).toMatchObject({ webhook_ids: null });
  });

  it('answers 422 unknown_webhook pointing at the id', async () => {
    const app = testApp();
    const id = await registerWebhook(app);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'unknown',
      },
      payload: {
        ...SMS,
        webhook_ids: [
          id,
          'wh-404',
        ],
      },
    });

    expect(response.statusCode).toBe(422);

    expect(response.json()).toMatchObject({
      code: 'unknown_webhook',
      errors: [
        {
          pointer: '/webhook_ids/1',
          detail: 'webhook wh-404 is not an enabled webhook of the account',
        },
      ],
    });
  });

  it.each([
    {
      name: 'an empty list',
      ids: [],
    },
    {
      name: '11 ids',
      ids: Array.from(
        { length: 11 },
        (
          _item,
          index,
        ) => `wh-${index}`,
      ),
    },
    {
      name: 'a repeated id',
      ids: [
        'wh-1',
        'wh-1',
      ],
    },
  ])('refuses $name with 422 validation_failed at /webhook_ids', async ({ ids }) => {
    const response = await testApp().inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'invalid-ids',
      },
      payload: {
        ...SMS,
        webhook_ids: ids,
      },
    });

    expect(response.statusCode).toBe(422);

    expect(response.json()).toMatchObject({
      code: 'validation_failed',
      errors: [{ pointer: '/webhook_ids' }],
    });
  });
});

describe('GET /v1/messages/{id}', () => {
  it('answers the message with an ETag and 304, and 404 to another account', async () => {
    const app = twoAccountApp();

    const created = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'read',
      },
      payload: SMS,
    });

    const read = await app.inject({
      method: 'GET',
      url: '/v1/messages/msg-1',
      headers: AUTHORIZED,
    });

    expect(read.statusCode).toBe(200);
    expect(read.body).toBe(created.body);
    expect(read.headers.etag).toMatch(/^W\/"/u);

    const revalidated = await app.inject({
      method: 'GET',
      url: '/v1/messages/msg-1',
      headers: {
        ...AUTHORIZED,
        'if-none-match': String(read.headers.etag),
      },
    });

    expect(revalidated.statusCode).toBe(304);

    const theirs = await app.inject({
      method: 'GET',
      url: '/v1/messages/msg-1',
      headers: { authorization: `Bearer ${OTHER_KEY}` },
    });

    expect(theirs.statusCode).toBe(404);
  });
});

describe('the webhook payload of a message', () => {
  /** Registers a webhook for the account of the good key and gives its id. */
  async function registerWebhook(app: ReturnType<typeof testApp>): Promise<string> {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/webhooks',
      headers: AUTHORIZED,
      payload: { url: 'https://hooks.example.com/pinned' },
    });

    return response.json<{ id: string }>().id;
  }

  it.each([
    [
      'an e-mail without HTML, named webhooks',
      {
        channel: 'email',
        recipient: 'Jane@Example.com',
        content: {
          subject: 'Hello',
          text: 'Hi',
        },
        metadata: { orderId: 'A-1' },
      },
      true,
    ],
    [
      'a scheduled SMS with camelCase metadata',
      {
        ...SMS,
        scheduled_at: '2026-12-08T09:30:00-03:00',
      },
      false,
    ],
    [
      'a push with camelCase data keys',
      {
        channel: 'push',
        recipient: 'd'.repeat(64),
        content: {
          title: 'Hi',
          body: 'There',
          data: {
            deepLink: 'app://orders/1',
            snake_key: 'kept',
          },
        },
      },
      false,
    ],
  ])('carries %s exactly as GET /v1/messages/{id} answers it, without events', async (
    _name,
    payload,
    namesWebhook,
  ) => {
    const inserted = vi.spyOn(
      InMemoryMessageRepository.prototype,
      'insert',
    );

    const app = testApp();
    const webhookIds = namesWebhook ? [await registerWebhook(app)] : undefined;

    const created = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'pinned',
      },
      payload: {
        ...payload,
        webhook_ids: webhookIds,
      },
    });

    expect(created.statusCode).toBe(201);

    const read = await app.inject({
      method: 'GET',
      url: String(created.headers.location),
      headers: AUTHORIZED,
    });

    const {
      events,
      ...representation
    } = read.json<Record<string, unknown>>();

    const [message] = inserted.mock.calls.at(-1) ?? [];

    inserted.mockRestore();

    expect(events).toBeInstanceOf(Array);

    if (message === undefined) {
      throw new Error('no message was inserted');
    }

    const body = webhookPayload({
      eventId: 'evt-1',
      eventType: 'message.queued',
      at: new Date('2026-12-07T10:00:00.000Z'),
      message: representationSourceOf(message),
    });

    expect(JSON.parse(JSON.stringify(body.data.message))).toEqual(representation);
    expect(representation).toMatchObject({ webhook_ids: webhookIds ?? null });
  });
});
