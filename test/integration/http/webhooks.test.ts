import { afterAll, describe, expect, it } from 'vitest';
import { fakeDestinationGuard } from '../../support/fakes.js';
import { testPool } from '../helpers.js';
import { integrationApp } from './setup.js';

const pool = testPool();

/** A host the fake guard finds private, as a name that resolves inside the network would be. */
const BLOCKED_HOST = 'internal.example.com';

const subject = await integrationApp(
  pool,
  { guard: fakeDestinationGuard({ [BLOCKED_HOST]: 'blocked' }) },
);

afterAll(async () => {
  await subject.app.close();
  await pool.end();
});

/** A webhook as the API answers it. */
interface WebhookBody {
  id: string;
  url: string;
  events: string[] | null;
  enabled: boolean;
  version: number;
  previous_secret_expires_at: string | null;
  created_at: string;
  updated_at: string;
  secret?: string;
}

type Headers = Record<string, string>;

/** `Authorization` for a new account's key. */
async function newAccountHeaders(name: string): Promise<Headers> {
  const created = await subject.newAccount(name);

  return { authorization: `Bearer ${created.apiKey}` };
}

async function postWebhook(
  headers: Headers,
  payload: Record<string, unknown> = { url: 'https://hooks.example.com/a' },
) {
  return subject.client.inject({
    method: 'POST',
    url: '/v1/webhooks',
    headers,
    payload,
  });
}

async function patchWebhook(
  headers: Headers,
  id: string,
  payload: Record<string, unknown>,
) {
  return subject.client.inject({
    method: 'PATCH',
    url: `/v1/webhooks/${id}`,
    headers: {
      ...headers,
      'content-type': 'application/merge-patch+json',
    },
    payload: JSON.stringify(payload),
  });
}

/** Creates a webhook for the account of `headers` and returns it as answered. */
async function createdWebhook(headers: Headers): Promise<WebhookBody> {
  const response = await postWebhook(headers);

  expect(response.statusCode).toBe(201);

  return response.json<WebhookBody>();
}

describe('POST /v1/webhooks against PostgreSQL', () => {
  it('answers 201 with the webhook, its Location, its strong ETag and its secret, which no read answers again', async () => {
    const headers = await newAccountHeaders('Create Ltd');

    const response = await postWebhook(
      headers,
      {
        url: 'https://Hooks.Example.com/a',
        events: [
          'message.failed',
          'message.delivered',
        ],
      },
    );

    expect(response.statusCode).toBe(201);
    expect(response.headers.etag).toBe('"1"');

    const body = response.json<WebhookBody>();

    expect(response.headers.location).toBe(`/v1/webhooks/${body.id}`);

    expect(body).toMatchObject({
      url: 'https://hooks.example.com/a',
      events: [
        'message.delivered',
        'message.failed',
      ],
      enabled: true,
      version: 1,
      previous_secret_expires_at: null,
    });

    expect(body.secret).toMatch(/^whsec_/u);

    const read = await subject.client.inject({
      method: 'GET',
      url: `/v1/webhooks/${body.id}`,
      headers,
    });

    expect(read.statusCode).toBe(200);
    expect(read.headers.etag).toBe('"1"');
    expect(read.json()).not.toHaveProperty('secret');

    const withoutSecret: Partial<WebhookBody> = { ...body };
    delete withoutSecret.secret;

    expect(read.json()).toEqual(withoutSecret);

    const list = await subject.client.inject({
      method: 'GET',
      url: '/v1/webhooks',
      headers,
    });

    expect(list.statusCode).toBe(200);

    expect(list.json()).toEqual({
      data: [withoutSecret],
      next_cursor: null,
    });
  });

  it('answers 304 to a read whose If-None-Match holds the current ETag', async () => {
    const headers = await newAccountHeaders('Cache Ltd');
    const webhook = await createdWebhook(headers);

    const response = await subject.client.inject({
      method: 'GET',
      url: `/v1/webhooks/${webhook.id}`,
      headers: {
        ...headers,
        'if-none-match': '"1"',
      },
    });

    expect(response.statusCode).toBe(304);
  });

  it('refuses a url the guard blocks with 422 webhook_url_not_allowed', async () => {
    const response = await postWebhook(
      await newAccountHeaders('Blocked Ltd'),
      { url: `https://${BLOCKED_HOST}/hook` },
    );

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: 'webhook_url_not_allowed' });
  });

  it('refuses a plain http url with 422 invalid_webhook_url, and an unknown event with 422 validation_failed', async () => {
    const headers = await newAccountHeaders('Rules Ltd');

    const insecure = await postWebhook(
      headers,
      { url: 'http://hooks.example.com/a' },
    );

    expect(insecure.statusCode).toBe(422);
    expect(insecure.json()).toMatchObject({ code: 'invalid_webhook_url' });

    const unknownEvent = await postWebhook(
      headers,
      {
        url: 'https://hooks.example.com/a',
        events: ['message.exploded'],
      },
    );

    expect(unknownEvent.statusCode).toBe(422);
    expect(unknownEvent.json()).toMatchObject({ code: 'validation_failed' });
  });

  it('refuses the eleventh webhook with 422 webhook_limit_reached, and takes one again after a delete', async () => {
    const headers = await newAccountHeaders('Limit Ltd');
    const webhooks: WebhookBody[] = [];

    for (let index = 0; index < 10; index += 1) {
      webhooks.push(await createdWebhook(headers));
    }

    const eleventh = await postWebhook(headers);

    expect(eleventh.statusCode).toBe(422);
    expect(eleventh.json()).toMatchObject({ code: 'webhook_limit_reached' });

    const page = await subject.client.inject({
      method: 'GET',
      url: '/v1/webhooks?limit=4',
      headers,
    });

    expect(page.json<{ data: WebhookBody[] }>().data).toHaveLength(4);
    expect(page.headers.link).toContain('rel="next"');

    const deleted = await subject.client.inject({
      method: 'DELETE',
      url: `/v1/webhooks/${webhooks[0]?.id ?? ''}`,
      headers: {
        ...headers,
        'if-match': '*',
      },
    });

    expect(deleted.statusCode).toBe(204);
    expect((await postWebhook(headers)).statusCode).toBe(201);
  });
});

describe('PATCH /v1/webhooks/{id} against PostgreSQL', () => {
  it('answers 200 with the next version and ETag when If-Match holds the current one', async () => {
    const headers = await newAccountHeaders('Patch Ltd');
    const webhook = await createdWebhook(headers);

    const response = await patchWebhook(
      {
        ...headers,
        'if-match': '"1"',
      },
      webhook.id,
      {
        enabled: false,
        events: ['message.delivered'],
      },
    );

    expect(response.statusCode).toBe(200);
    expect(response.headers.etag).toBe('"2"');

    expect(response.json()).toMatchObject({
      enabled: false,
      events: ['message.delivered'],
      version: 2,
    });

    const reset = await patchWebhook(
      {
        ...headers,
        'if-match': '*',
      },
      webhook.id,
      { events: null },
    );

    expect(reset.statusCode).toBe(200);

    expect(reset.json()).toMatchObject({
      events: null,
      version: 3,
    });
  });

  it('answers 412 when If-Match names another version, and 428 without If-Match', async () => {
    const headers = await newAccountHeaders('Stale Ltd');
    const webhook = await createdWebhook(headers);

    const stale = await patchWebhook(
      {
        ...headers,
        'if-match': '"7"',
      },
      webhook.id,
      { enabled: false },
    );

    expect(stale.statusCode).toBe(412);
    expect(stale.json()).toMatchObject({ code: 'precondition_failed' });

    const missing = await patchWebhook(
      headers,
      webhook.id,
      { enabled: false },
    );

    expect(missing.statusCode).toBe(428);
    expect(missing.json()).toMatchObject({ code: 'precondition_required' });
  });

  it('refuses a url the guard blocks with 422 and keeps the webhook as it was', async () => {
    const headers = await newAccountHeaders('Patch Blocked Ltd');
    const webhook = await createdWebhook(headers);

    const response = await patchWebhook(
      {
        ...headers,
        'if-match': '"1"',
      },
      webhook.id,
      { url: `https://${BLOCKED_HOST}/hook` },
    );

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: 'webhook_url_not_allowed' });

    const read = await subject.client.inject({
      method: 'GET',
      url: `/v1/webhooks/${webhook.id}`,
      headers,
    });

    expect(read.json()).toMatchObject({
      url: webhook.url,
      version: 1,
    });
  });

  it('refuses a body sent as application/json with 415', async () => {
    const headers = await newAccountHeaders('Media Ltd');
    const webhook = await createdWebhook(headers);

    const response = await subject.client.inject({
      method: 'PATCH',
      url: `/v1/webhooks/${webhook.id}`,
      headers: {
        ...headers,
        'if-match': '"1"',
      },
      payload: { enabled: false },
    });

    expect(response.statusCode).toBe(415);
  });
});

describe('DELETE /v1/webhooks/{id} against PostgreSQL', () => {
  it('answers 428 without If-Match, 412 with a stale one, then 204, then 404', async () => {
    const headers = await newAccountHeaders('Delete Ltd');
    const webhook = await createdWebhook(headers);
    const url = `/v1/webhooks/${webhook.id}`;

    const missing = await subject.client.inject({
      method: 'DELETE',
      url,
      headers,
    });

    expect(missing.statusCode).toBe(428);
    expect(missing.json()).toMatchObject({ code: 'precondition_required' });

    const stale = await subject.client.inject({
      method: 'DELETE',
      url,
      headers: {
        ...headers,
        'if-match': '"2"',
      },
    });

    expect(stale.statusCode).toBe(412);
    expect(stale.json()).toMatchObject({ code: 'precondition_failed' });

    const deleted = await subject.client.inject({
      method: 'DELETE',
      url,
      headers: {
        ...headers,
        'if-match': '"1"',
      },
    });

    expect(deleted.statusCode).toBe(204);

    const again = await subject.client.inject({
      method: 'DELETE',
      url,
      headers: {
        ...headers,
        'if-match': '*',
      },
    });

    expect(again.statusCode).toBe(404);

    const read = await subject.client.inject({
      method: 'GET',
      url,
      headers,
    });

    expect(read.statusCode).toBe(404);
  });
});

describe('POST /v1/webhooks/{id}/secret-rotations against PostgreSQL', () => {
  it('answers 201 with a new secret, the next version and when the old secret stops signing', async () => {
    const headers = await newAccountHeaders('Rotate Ltd');
    const webhook = await createdWebhook(headers);

    const response = await subject.client.inject({
      method: 'POST',
      url: `/v1/webhooks/${webhook.id}/secret-rotations`,
      headers,
    });

    expect(response.statusCode).toBe(201);
    expect(response.headers.etag).toBe('"2"');

    const rotated = response.json<WebhookBody>();

    expect(rotated.secret).toMatch(/^whsec_/u);
    expect(rotated.secret).not.toBe(webhook.secret);
    expect(rotated.version).toBe(2);
    expect(rotated.previous_secret_expires_at).not.toBeNull();

    const stale = await subject.client.inject({
      method: 'POST',
      url: `/v1/webhooks/${webhook.id}/secret-rotations`,
      headers: {
        ...headers,
        'if-match': '"1"',
      },
    });

    expect(stale.statusCode).toBe(412);
  });
});

describe('another account\'s webhook', () => {
  it('is 404 on every route', async () => {
    const owner = await newAccountHeaders('Owner Ltd');
    const intruder = await newAccountHeaders('Intruder Ltd');
    const webhook = await createdWebhook(owner);
    const url = `/v1/webhooks/${webhook.id}`;

    const responses = [
      await subject.client.inject({
        method: 'GET',
        url,
        headers: intruder,
      }),
      await patchWebhook(
        {
          ...intruder,
          'if-match': '*',
        },
        webhook.id,
        { enabled: false },
      ),
      await subject.client.inject({
        method: 'DELETE',
        url,
        headers: {
          ...intruder,
          'if-match': '*',
        },
      }),
      await subject.client.inject({
        method: 'POST',
        url: `${url}/secret-rotations`,
        headers: intruder,
      }),
    ];

    expect(responses.map((response) => response.statusCode)).toEqual([
      404,
      404,
      404,
      404,
    ]);

    const list = await subject.client.inject({
      method: 'GET',
      url: '/v1/webhooks',
      headers: intruder,
    });

    expect(list.json()).toEqual({
      data: [],
      next_cursor: null,
    });

    const read = await subject.client.inject({
      method: 'GET',
      url,
      headers: owner,
    });

    expect(read.json()).toMatchObject({
      enabled: true,
      version: 1,
    });
  });
});
