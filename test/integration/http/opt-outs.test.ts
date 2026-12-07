import { afterAll, describe, expect, it } from 'vitest';
import { testPool } from '../helpers.js';
import { integrationApp } from './setup.js';

const pool = testPool();

/** A clock one second further on each call, so the opt-outs of a test are created in the order it posts them. */
let ticks = 0;

const subject = await integrationApp(
  pool,
  {
    clock: {
      now: () => {
        ticks += 1;

        return new Date(Date.UTC(
          2026,
          11,
          7,
        ) + ticks * 1000);
      },
    },
  },
);

afterAll(async () => {
  await subject.app.close();
  await pool.end();
});

/** An opt-out as the API answers it. */
interface OptOutBody {
  id: string;
  channel: string;
  recipient: string;
  created_at: string;
}

/** A page of opt-outs as the API answers it. */
interface PageBody {
  data: OptOutBody[];
  next_cursor: string | null;
}

/** `Authorization` for a new account's key. */
async function newAccountHeaders(name: string): Promise<{ authorization: string }> {
  const created = await subject.newAccount(name);

  return { authorization: `Bearer ${created.apiKey}` };
}

/** Opts `recipient` out of `channel` for the account of `headers`. */
async function postOptOut(
  headers: { authorization: string },
  payload: Record<string, unknown>,
) {
  return subject.client.inject({
    method: 'POST',
    url: '/v1/opt-outs',
    headers,
    payload,
  });
}

describe('POST /v1/opt-outs against PostgreSQL', () => {
  it('answers 201, then 200 with the same opt-out for the number written another way', async () => {
    const headers = await newAccountHeaders('Idempotent Ltd');

    const first = await postOptOut(
      headers,
      {
        channel: 'sms',
        recipient: '+55 11 98765-4321',
      },
    );

    expect(first.statusCode).toBe(201);

    expect(first.json()).toMatchObject({
      channel: 'sms',
      recipient: '+5511987654321',
    });

    const second = await postOptOut(
      headers,
      {
        channel: 'sms',
        recipient: '+55 (11) 98765.4321',
      },
    );

    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
  });

  it('refuses an unknown property with 422 and its pointer', async () => {
    const response = await postOptOut(
      await newAccountHeaders('Strict Ltd'),
      {
        channel: 'email',
        recipient: 'jane@example.com',
        reason: 'asked by phone',
      },
    );

    expect(response.statusCode).toBe(422);

    expect(response.json()).toMatchObject({
      code: 'validation_failed',
      errors: [
        {
          pointer: '/reason',
          detail: 'unknown property',
        },
      ],
    });
  });

  it('refuses a recipient that does not parse for its channel with 422 invalid_recipient', async () => {
    const response = await postOptOut(
      await newAccountHeaders('Wrong Channel Ltd'),
      {
        channel: 'email',
        recipient: '+5511987654321',
      },
    );

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: 'invalid_recipient' });
  });
});

describe('GET and DELETE /v1/opt-outs/{id} against PostgreSQL', () => {
  it('answers the opt-out to its account and 404 to another one', async () => {
    const mine = await newAccountHeaders('Mine Ltd');
    const theirs = await newAccountHeaders('Theirs Ltd');

    const created = (await postOptOut(
      mine,
      {
        channel: 'email',
        recipient: 'Jane@Example.com',
      },
    )).json<OptOutBody>();

    const own = await subject.client.inject({
      method: 'GET',
      url: `/v1/opt-outs/${created.id}`,
      headers: mine,
    });

    expect(own.statusCode).toBe(200);

    expect(own.json()).toEqual({
      ...created,
      recipient: 'Jane@example.com',
    });

    const [
      read,
      deleted,
    ] = await Promise.all([
      subject.client.inject({
        method: 'GET',
        url: `/v1/opt-outs/${created.id}`,
        headers: theirs,
      }),
      subject.client.inject({
        method: 'DELETE',
        url: `/v1/opt-outs/${created.id}`,
        headers: theirs,
      }),
    ]);

    expect([
      read.statusCode,
      deleted.statusCode,
    ]).toEqual([
      404,
      404,
    ]);

    expect(read.json()).toMatchObject({ code: 'not_found' });
  });

  it('answers DELETE with 204, then 404', async () => {
    const headers = await newAccountHeaders('Delete Ltd');

    const created = (await postOptOut(
      headers,
      {
        channel: 'push',
        recipient: 'd'.repeat(64),
      },
    )).json<OptOutBody>();

    const first = await subject.client.inject({
      method: 'DELETE',
      url: `/v1/opt-outs/${created.id}`,
      headers,
    });

    expect(first.statusCode).toBe(204);
    expect(first.body).toBe('');

    const second = await subject.client.inject({
      method: 'DELETE',
      url: `/v1/opt-outs/${created.id}`,
      headers,
    });

    expect(second.statusCode).toBe(404);

    const read = await subject.client.inject({
      method: 'GET',
      url: `/v1/opt-outs/${created.id}`,
      headers,
    });

    expect(read.statusCode).toBe(404);
  });

  it('answers 304 to an If-None-Match that holds the current ETag', async () => {
    const headers = await newAccountHeaders('Conditional Ltd');

    const created = (await postOptOut(
      headers,
      {
        channel: 'email',
        recipient: 'cache@example.com',
      },
    )).json<OptOutBody>();

    const first = await subject.client.inject({
      method: 'GET',
      url: `/v1/opt-outs/${created.id}`,
      headers,
    });

    expect(first.headers.etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);

    const second = await subject.client.inject({
      method: 'GET',
      url: `/v1/opt-outs/${created.id}`,
      headers: {
        ...headers,
        'if-none-match': String(first.headers.etag),
      },
    });

    expect(second.statusCode).toBe(304);
    expect(second.body).toBe('');
    expect(second.headers.etag).toBe(first.headers.etag);
  });
});

describe('GET /v1/opt-outs against PostgreSQL', () => {
  it('pages through five opt-outs in three pages, following the Link header', async () => {
    const headers = await newAccountHeaders('Pages Ltd');
    const recipients: string[] = [];

    for (const index of [
      1,
      2,
      3,
      4,
      5,
    ]) {
      const created = await postOptOut(
        headers,
        {
          channel: 'email',
          recipient: `user${index}@example.com`,
        },
      );

      recipients.push(created.json<OptOutBody>().recipient);
    }

    await postOptOut(
      await newAccountHeaders('Other Ltd'),
      {
        channel: 'email',
        recipient: 'other@example.com',
      },
    );

    const pages: PageBody[] = [];
    const links: (string | undefined)[] = [];
    let url: string | undefined = '/v1/opt-outs?limit=2';

    while (url !== undefined) {
      const response = await subject.client.inject({
        method: 'GET',
        url,
        headers,
      });

      expect(response.statusCode).toBe(200);

      const page = response.json<PageBody>();
      const link = response.headers.link as string | undefined;

      pages.push(page);
      links.push(link);
      url = /^<([^>]+)>; rel="next"$/u.exec(link ?? '')?.[1];
    }

    expect(pages.map((page) => page.data.length)).toEqual([
      2,
      2,
      1,
    ]);

    expect(pages.flatMap((page) => page.data.map((optOut) => optOut.recipient))).toEqual(recipients);
    expect(pages.at(-1)?.next_cursor).toBeNull();
    expect(links.at(-1)).toBeUndefined();

    expect(links[0]).toBe(`</v1/opt-outs?limit=2&cursor=${pages[0]?.next_cursor ?? ''}>; rel="next"`);
  });

  it('answers the first page with a limit of 50 by default, and filters by channel', async () => {
    const headers = await newAccountHeaders('Filter Ltd');

    await postOptOut(
      headers,
      {
        channel: 'email',
        recipient: 'jane@example.com',
      },
    );

    await postOptOut(
      headers,
      {
        channel: 'sms',
        recipient: '+14155550100',
      },
    );

    const all = await subject.client.inject({
      method: 'GET',
      url: '/v1/opt-outs',
      headers,
    });

    expect(all.json<PageBody>().data).toHaveLength(2);
    expect(all.headers.link).toBeUndefined();

    const sms = await subject.client.inject({
      method: 'GET',
      url: '/v1/opt-outs?channel=sms',
      headers,
    });

    expect(sms.json<PageBody>().data.map((optOut) => optOut.recipient)).toEqual(['+14155550100']);
  });

  it('answers 304 to an If-None-Match that holds the ETag of the page', async () => {
    const headers = await newAccountHeaders('Page Cache Ltd');

    const first = await subject.client.inject({
      method: 'GET',
      url: '/v1/opt-outs',
      headers,
    });

    const second = await subject.client.inject({
      method: 'GET',
      url: '/v1/opt-outs',
      headers: {
        ...headers,
        'if-none-match': String(first.headers.etag),
      },
    });

    expect(second.statusCode).toBe(304);
  });

  it.each([
    [
      'a limit of 0',
      'limit=0',
      '/limit',
    ],
    [
      'a limit of 101',
      'limit=101',
      '/limit',
    ],
    [
      'a cursor it did not issue',
      'cursor=bogus',
      '/cursor',
    ],
    [
      'an unknown parameter',
      'page=2',
      '/page',
    ],
  ])('refuses %s with 422 and its pointer', async (
    _case,
    query,
    pointer,
  ) => {
    const response = await subject.client.inject({
      method: 'GET',
      url: `/v1/opt-outs?${query}`,
      headers: await newAccountHeaders('Bad Query Ltd'),
    });

    expect(response.statusCode).toBe(422);
    expect(response.json<{ errors: { pointer: string }[] }>().errors.map((error) => error.pointer)).toEqual([pointer]);
  });
});
