import { afterAll, describe, expect, it } from 'vitest';
import { testPool } from '../helpers.js';
import { integrationApp } from './setup.js';

const pool = testPool();
const subject = await integrationApp(pool);

afterAll(async () => {
  await subject.app.close();
  await pool.end();
});

/** A new account: its id and the `Authorization` of its key. */
async function newAccount(name: string): Promise<{
  accountId: string;
  authorization: string;
}> {
  const created = await subject.newAccount(name);

  return {
    accountId: created.account.id,
    authorization: `Bearer ${created.apiKey}`,
  };
}

const SMS = {
  channel: 'sms',
  recipient: '+55 11 98765-4321',
  content: { text: 'Your code is 1234' },
  metadata: {
    orderId: 'A-1',
    'Customer-Ref': 'c 42',
  },
};

/** Submits `payload` for the account of `authorization`, under `key`. */
async function submit(
  authorization: string,
  key: string,
  payload: Record<string, unknown> = SMS,
) {
  return subject.client.inject({
    method: 'POST',
    url: '/v1/messages',
    headers: {
      authorization,
      'idempotency-key': key,
    },
    payload,
  });
}

/** How many rows the account has in `messages` and in `outbox`. */
async function rowCounts(accountId: string): Promise<{
  messages: number;
  outbox: number;
}> {
  const { rows: [row] } = await pool.query<{
    messages: number;
    outbox: number;
  }>(
    `SELECT (SELECT count(*) FROM messages WHERE account_id = $1)::int AS messages,
            (SELECT count(*) FROM outbox WHERE partition_key = $1)::int AS outbox`,
    [accountId],
  );

  return row ?? {
    messages: -1,
    outbox: -1,
  };
}

describe('POST /v1/messages against PostgreSQL', () => {
  it('stores one message and one outbox row for 20 concurrent requests with one key', async () => {
    const account = await newAccount('Concurrent Ltd');

    const responses = await Promise.all(Array.from(
      { length: 20 },
      () => submit(
        account.authorization,
        'one-key',
      ),
    ));

    const created = responses.filter((response) => response.statusCode === 201);
    const inFlight = responses.filter((response) => response.statusCode === 409);

    expect(created.length + inFlight.length).toBe(20);
    expect(created.length).toBeGreaterThanOrEqual(1);
    expect(new Set(created.map((response) => response.body)).size).toBe(1);
    expect(new Set(created.map((response) => response.headers.location)).size).toBe(1);

    for (const response of inFlight) {
      expect(response.headers['retry-after']).toBe('1');
      expect(response.json()).toMatchObject({ code: 'idempotency_key_in_flight' });
    }

    expect(await rowCounts(account.accountId)).toEqual({
      messages: 1,
      outbox: 1,
    });
  });

  it('answers a retry after the commit with the same bytes, status and Location', async () => {
    const account = await newAccount('Retry Ltd');

    const first = await submit(
      account.authorization,
      'retry',
    );

    const second = await submit(
      account.authorization,
      'retry',
      {
        ...SMS,
        recipient: '+5511987654321',
      },
    );

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(second.headers.location).toBe(first.headers.location);
    expect(second.body).toBe(first.body);

    expect(first.json()).toMatchObject({
      status: 'queued',
      recipient: '+5511987654321',
    });

    expect(await rowCounts(account.accountId)).toEqual({
      messages: 1,
      outbox: 1,
    });
  });

  it('refuses the same key with another body with 422 idempotency_key_reused', async () => {
    const account = await newAccount('Reuse Ltd');

    await submit(
      account.authorization,
      'reused',
    );

    const response = await submit(
      account.authorization,
      'reused',
      {
        ...SMS,
        content: { text: 'Another text' },
      },
    );

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: 'idempotency_key_reused' });
  });

  it('refuses a missing key with 400 and a key over 255 characters with 422', async () => {
    const account = await newAccount('Keys Ltd');

    const missing = await subject.client.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { authorization: account.authorization },
      payload: SMS,
    });

    const tooLong = await submit(
      account.authorization,
      'k'.repeat(256),
    );

    expect(missing.statusCode).toBe(400);
    expect(missing.json()).toMatchObject({ code: 'idempotency_key_missing' });
    expect(tooLong.statusCode).toBe(422);
    expect(tooLong.json()).toMatchObject({ code: 'invalid_idempotency_key' });

    expect(await rowCounts(account.accountId)).toEqual({
      messages: 0,
      outbox: 0,
    });
  });

  it('refuses an unknown property with 422 and its pointer', async () => {
    const response = await submit(
      (await newAccount('Strict Ltd')).authorization,
      'strict',
      {
        ...SMS,
        priority: 'high',
      },
    );

    expect(response.statusCode).toBe(422);

    expect(response.json()).toMatchObject({
      code: 'validation_failed',
      errors: [
        {
          pointer: '/priority',
          detail: 'unknown property',
        },
      ],
    });
  });

  it('answers 201 rejected for an opted-out recipient, with no outbox row', async () => {
    const account = await newAccount('Opted Out Ltd');

    await subject.client.inject({
      method: 'POST',
      url: '/v1/opt-outs',
      headers: { authorization: account.authorization },
      payload: {
        channel: 'sms',
        recipient: '+5511987654321',
      },
    });

    const response = await submit(
      account.authorization,
      'opted-out',
    );

    expect(response.statusCode).toBe(201);

    expect(response.json<{ events: unknown[] }>().events.at(-1)).toMatchObject({
      type: 'rejected',
      reason: 'opted_out',
    });

    expect(response.json()).toMatchObject({ status: 'rejected' });

    expect(await rowCounts(account.accountId)).toEqual({
      messages: 1,
      outbox: 0,
    });
  });

  it('makes a scheduled message due at its schedule', async () => {
    const account = await newAccount('Scheduled Ltd');

    await submit(
      account.authorization,
      'scheduled',
      {
        ...SMS,
        scheduled_at: '2026-12-08T09:30:00Z',
      },
    );

    const { rows } = await pool.query<{ available_at: Date }>(
      'SELECT available_at FROM outbox WHERE partition_key = $1',
      [account.accountId],
    );

    expect(rows).toEqual([{ available_at: new Date('2026-12-08T09:30:00Z') }]);
  });
});

describe('GET /v1/messages/{id} against PostgreSQL', () => {
  it('answers the message, with metadata and push data keys unchanged, and 304 to its ETag', async () => {
    const account = await newAccount('Reader Ltd');

    const created = await submit(
      account.authorization,
      'push',
      {
        channel: 'push',
        recipient: 'd'.repeat(64),
        content: {
          title: 'Order shipped',
          body: 'On its way',
          data: {
            deepLink: 'app://orders/1',
            snake_key: 'kept',
          },
        },
        metadata: SMS.metadata,
      },
    );

    const location = String(created.headers.location);

    const read = await subject.client.inject({
      method: 'GET',
      url: location,
      headers: { authorization: account.authorization },
    });

    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual(created.json());

    expect(read.json()).toMatchObject({
      content: {
        data: {
          deepLink: 'app://orders/1',
          snake_key: 'kept',
        },
      },
      metadata: {
        orderId: 'A-1',
        'Customer-Ref': 'c 42',
      },
    });

    const revalidated = await subject.client.inject({
      method: 'GET',
      url: location,
      headers: {
        authorization: account.authorization,
        'if-none-match': String(read.headers.etag),
      },
    });

    expect(revalidated.statusCode).toBe(304);
    expect(revalidated.body).toBe('');
  });

  it('answers 404 to another account and for an unknown id', async () => {
    const mine = await newAccount('Owner Ltd');
    const theirs = await newAccount('Stranger Ltd');

    const created = await submit(
      mine.authorization,
      'private',
    );

    const [
      other,
      unknown,
    ] = await Promise.all([
      subject.client.inject({
        method: 'GET',
        url: String(created.headers.location),
        headers: { authorization: theirs.authorization },
      }),
      subject.client.inject({
        method: 'GET',
        url: '/v1/messages/does-not-exist',
        headers: { authorization: mine.authorization },
      }),
    ]);

    expect(other.statusCode).toBe(404);
    expect(other.json()).toMatchObject({ code: 'not_found' });
    expect(unknown.statusCode).toBe(404);
  });
});
