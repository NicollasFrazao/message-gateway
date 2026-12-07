import { afterAll, describe, expect, it } from 'vitest';
import { testPool } from '../helpers.js';
import { integrationApp } from './setup.js';

const pool = testPool();

/** The instant the ticking clock starts from. */
const START = Date.UTC(
  2026,
  11,
  7,
);

/** A clock one second further on each call, so the messages of a test are created in the order it submits them. */
let ticks = 0;

const subject = await integrationApp(
  pool,
  {
    clock: {
      now: () => {
        ticks += 1;

        return new Date(START + ticks * 1000);
      },
    },
  },
);

afterAll(async () => {
  await subject.app.close();
  await pool.end();
});

/** A message as the list answers it. */
interface MessageBody {
  id: string;
  status: string;
  channel: string;
  created_at: string;
}

/** An event as the API answers it. */
interface EventBody {
  type: string;
  reason: string | null;
}

/** A page as the API answers it. */
interface PageBody<Item> {
  data: Item[];
  next_cursor: string | null;
}

const SMS = {
  channel: 'sms',
  recipient: '+55 11 98765-4321',
  content: { text: 'Your code is 1234' },
};

const EMAIL = {
  channel: 'email',
  recipient: 'jane@example.com',
  content: {
    subject: 'Hello',
    text: 'Hi Jane',
  },
};

/** `Authorization` for a new account's key. */
async function newAccountHeaders(name: string): Promise<{ authorization: string }> {
  const created = await subject.newAccount(name);

  return { authorization: `Bearer ${created.apiKey}` };
}

let keys = 0;

/** Submits `payload` for the account of `headers`, under a new key, and gives the message. */
async function submit(
  headers: { authorization: string },
  payload: Record<string, unknown> = SMS,
): Promise<MessageBody> {
  keys += 1;

  const response = await subject.client.inject({
    method: 'POST',
    url: '/v1/messages',
    headers: {
      ...headers,
      'idempotency-key': `key-${keys}`,
    },
    payload,
  });

  expect(response.statusCode).toBe(201);

  return response.json<MessageBody>();
}

/** GETs `url` for the account of `headers`. */
async function get(
  headers: { authorization: string },
  url: string,
) {
  return subject.client.inject({
    method: 'GET',
    url,
    headers,
  });
}

/** Follows the `Link` header from `url` to the last page, and gives every page and its `Link`. */
async function allPages<Item>(
  headers: { authorization: string },
  url: string,
): Promise<{
  pages: PageBody<Item>[];
  links: (string | undefined)[];
}> {
  const pages: PageBody<Item>[] = [];
  const links: (string | undefined)[] = [];
  let next: string | undefined = url;

  while (next !== undefined) {
    const response = await get(
      headers,
      next,
    );

    expect(response.statusCode).toBe(200);

    const link = response.headers.link as string | undefined;

    pages.push(response.json<PageBody<Item>>());
    links.push(link);
    next = /^<([^>]+)>; rel="next"$/u.exec(link ?? '')?.[1];
  }

  return {
    pages,
    links,
  };
}

/** The ids of a page of messages. */
function idsOf(response: { json: () => unknown }): string[] {
  return (response.json() as PageBody<MessageBody>).data.map((message) => message.id);
}

describe('GET /v1/messages/{id}/events against PostgreSQL', () => {
  it('lists accepted then queued for a queued message, and 304 to its ETag', async () => {
    const headers = await newAccountHeaders('Events Ltd');
    const message = await submit(headers);
    const url = `/v1/messages/${message.id}/events`;

    const response = await get(
      headers,
      url,
    );

    expect(response.statusCode).toBe(200);

    expect(response.json<PageBody<EventBody>>()).toMatchObject({
      data: [
        {
          type: 'accepted',
          reason: null,
        },
        {
          type: 'queued',
          reason: null,
        },
      ],
      next_cursor: null,
    });

    expect(response.headers.link).toBeUndefined();

    const revalidated = await subject.client.inject({
      method: 'GET',
      url,
      headers: {
        ...headers,
        'if-none-match': String(response.headers.etag),
      },
    });

    expect(revalidated.statusCode).toBe(304);
  });

  it('lists accepted then rejected with reason opted_out for an opted-out recipient, a page at a time', async () => {
    const headers = await newAccountHeaders('Opted Out Events Ltd');

    await subject.client.inject({
      method: 'POST',
      url: '/v1/opt-outs',
      headers,
      payload: {
        channel: 'sms',
        recipient: '+5511987654321',
      },
    });

    const message = await submit(headers);

    const {
      pages,
      links,
    } = await allPages<EventBody>(
      headers,
      `/v1/messages/${message.id}/events?limit=1`,
    );

    expect(pages.map((page) => page.data)).toEqual([
      [expect.objectContaining({ type: 'accepted' })],
      [
        expect.objectContaining({
          type: 'rejected',
          reason: 'opted_out',
        }),
      ],
    ]);

    expect(links[0]).toBe(`</v1/messages/${message.id}/events?limit=1&cursor=${pages[0]?.next_cursor ?? ''}>; rel="next"`);
    expect(links[1]).toBeUndefined();
  });

  it('answers 404 to another account and for an unknown id', async () => {
    const message = await submit(await newAccountHeaders('Events Owner Ltd'));

    const other = await get(
      await newAccountHeaders('Events Stranger Ltd'),
      `/v1/messages/${message.id}/events`,
    );

    const unknown = await get(
      await newAccountHeaders('Events Unknown Ltd'),
      '/v1/messages/does-not-exist/events',
    );

    expect(other.statusCode).toBe(404);
    expect(other.json()).toMatchObject({ code: 'not_found' });
    expect(unknown.statusCode).toBe(404);
  });

  it('refuses a cursor of the message list with 422 at /cursor', async () => {
    const headers = await newAccountHeaders('Event Cursor Ltd');
    const message = await submit(headers);

    await submit(headers);

    const list = await get(
      headers,
      '/v1/messages?limit=1',
    );

    const response = await get(
      headers,
      `/v1/messages/${message.id}/events?cursor=${list.json<PageBody<MessageBody>>().next_cursor ?? ''}`,
    );

    expect(response.statusCode).toBe(422);
    expect(response.json<{ errors: { pointer: string }[] }>().errors.map((error) => error.pointer)).toEqual(['/cursor']);
  });
});

describe('GET /v1/messages against PostgreSQL', () => {
  it('pages through five messages newest first, following the Link header, none twice and none of another account', async () => {
    const headers = await newAccountHeaders('Message Pages Ltd');
    const ids: string[] = [];

    for (let index = 0; index < 5; index += 1) {
      ids.push((await submit(headers)).id);
    }

    await submit(await newAccountHeaders('Message Pages Other Ltd'));

    const {
      pages,
      links,
    } = await allPages<MessageBody>(
      headers,
      '/v1/messages?limit=2',
    );

    expect(pages.map((page) => page.data.length)).toEqual([
      2,
      2,
      1,
    ]);

    expect(pages.flatMap((page) => page.data.map((message) => message.id))).toEqual(ids.toReversed());
    expect(pages.at(-1)?.next_cursor).toBeNull();
    expect(links.at(-1)).toBeUndefined();
    expect(links[0]).toBe(`</v1/messages?limit=2&cursor=${pages[0]?.next_cursor ?? ''}>; rel="next"`);
  });

  it('answers messages without their events, and 304 to the ETag of the page', async () => {
    const headers = await newAccountHeaders('Message Cache Ltd');
    const message = await submit(headers);

    const first = await get(
      headers,
      '/v1/messages',
    );

    expect(first.json<PageBody<Record<string, unknown>>>().data.map((item) => Object.hasOwn(
      item,
      'events',
    ))).toEqual([false]);

    expect(first.json()).toMatchObject({
      data: [
        {
          id: message.id,
          status: 'queued',
          channel: 'sms',
          recipient: '+5511987654321',
        },
      ],
    });

    const second = await subject.client.inject({
      method: 'GET',
      url: '/v1/messages',
      headers: {
        ...headers,
        'if-none-match': String(first.headers.etag),
      },
    });

    expect(second.statusCode).toBe(304);
  });

  it('narrows the list by status, channel and batch_id', async () => {
    const headers = await newAccountHeaders('Message Filters Ltd');

    await subject.client.inject({
      method: 'POST',
      url: '/v1/opt-outs',
      headers,
      payload: {
        channel: 'sms',
        recipient: '+5511987654321',
      },
    });

    const rejected = await submit(headers);

    const email = await submit(
      headers,
      EMAIL,
    );

    expect(idsOf(await get(
      headers,
      '/v1/messages?status=rejected',
    ))).toEqual([rejected.id]);

    expect(idsOf(await get(
      headers,
      '/v1/messages?status=queued',
    ))).toEqual([email.id]);

    expect(idsOf(await get(
      headers,
      '/v1/messages?channel=email',
    ))).toEqual([email.id]);

    expect(idsOf(await get(
      headers,
      '/v1/messages?batch_id=batch-1',
    ))).toEqual([]);
  });

  it('includes created_from and excludes created_to at the boundaries', async () => {
    const headers = await newAccountHeaders('Message Dates Ltd');
    const first = await submit(headers);
    const second = await submit(headers);
    const third = await submit(headers);

    const from = encodeURIComponent(second.created_at);
    const to = encodeURIComponent(third.created_at);

    expect(idsOf(await get(
      headers,
      `/v1/messages?created_from=${from}`,
    ))).toEqual([
      third.id,
      second.id,
    ]);

    expect(idsOf(await get(
      headers,
      `/v1/messages?created_to=${from}`,
    ))).toEqual([first.id]);

    expect(idsOf(await get(
      headers,
      `/v1/messages?created_from=${from}&created_to=${to}`,
    ))).toEqual([second.id]);
  });

  it.each([
    [
      'a created_to equal to created_from',
      'created_from=2026-12-07T10:00:00Z&created_to=2026-12-07T10:00:00Z',
      '/created_to',
    ],
    [
      'a created_to before created_from',
      'created_from=2026-12-07T10:00:00Z&created_to=2026-12-07T07:00:00-03:00',
      '/created_to',
    ],
    [
      'a created_from that is not a date-time',
      'created_from=yesterday',
      '/created_from',
    ],
    [
      'an unknown status',
      'status=lost',
      '/status',
    ],
    [
      'an unknown channel',
      'channel=fax',
      '/channel',
    ],
    [
      'a cursor it did not issue',
      'cursor=bogus',
      '/cursor',
    ],
    [
      'a limit of 101',
      'limit=101',
      '/limit',
    ],
  ])('refuses %s with 422 and its pointer', async (
    _case,
    query,
    pointer,
  ) => {
    const response = await get(
      await newAccountHeaders('Message Bad Query Ltd'),
      `/v1/messages?${query}`,
    );

    expect(response.statusCode).toBe(422);
    expect(response.json<{ errors: { pointer: string }[] }>().errors.map((error) => error.pointer)).toEqual([pointer]);
  });
});
