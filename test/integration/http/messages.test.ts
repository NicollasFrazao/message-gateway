import pg from 'pg';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { testPool } from '../helpers.js';
import { integrationApp } from './setup.js';

const pool = testPool();
const subject = await integrationApp(pool);

afterAll(async () => {
  await subject.app.close();
  await pool.end();
});

afterEach(() => {
  vi.restoreAllMocks();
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

/** Registers a webhook for the account of `authorization`, disabled when told so, and returns its id. */
async function registerWebhook(
  authorization: string,
  enabled = true,
): Promise<string> {
  const response = await subject.client.inject({
    method: 'POST',
    url: '/v1/webhooks',
    headers: { authorization },
    payload: {
      url: 'https://hooks.example.com/messages',
      enabled,
    },
  });

  return response.json<{ id: string }>().id;
}

/** Records every statement sent to PostgreSQL from now on, in order. */
function recordStatements(): () => string[] {
  const query = vi.spyOn(
    pg.Client.prototype,
    'query',
  );

  return () => query.mock.calls.map(([statement]) => (typeof statement === 'string' ? statement : ''));
}

/** Whether a statement is the check of the named ids, not the fan-out's read of the receivers (FOR SHARE). */
function isWebhookCheck(statement: string): boolean {
  return statement.includes('FROM webhooks') && !statement.includes('FOR SHARE');
}

/** Whether a statement is the fan-out's read of the receivers, in the event's transaction. */
function isReceiverRead(statement: string): boolean {
  return statement.includes('FROM webhooks') && statement.includes('FOR SHARE');
}

describe('POST /v1/messages with webhook_ids against PostgreSQL', () => {
  it('echoes the ids in the 201, in GET and in the list, and null without them', async () => {
    const account = await newAccount('Named Webhooks Ltd');

    const ids = [
      await registerWebhook(account.authorization),
      await registerWebhook(account.authorization),
    ].toReversed();

    const named = await submit(
      account.authorization,
      'named',
      {
        ...SMS,
        webhook_ids: ids,
      },
    );

    expect(named.statusCode).toBe(201);
    expect(named.json()).toMatchObject({ webhook_ids: ids });

    const unnamed = await submit(
      account.authorization,
      'unnamed',
    );

    expect(unnamed.json()).toMatchObject({ webhook_ids: null });

    const read = await subject.client.inject({
      method: 'GET',
      url: String(named.headers.location),
      headers: { authorization: account.authorization },
    });

    expect(read.json()).toMatchObject({ webhook_ids: ids });

    const list = await subject.client.inject({
      method: 'GET',
      url: '/v1/messages',
      headers: { authorization: account.authorization },
    });

    const listed = list.json<{ data: { webhook_ids: string[] | null }[] }>().data.map((message) => message.webhook_ids);

    expect(listed).toHaveLength(2);

    expect(listed).toEqual(expect.arrayContaining([
      null,
      ids,
    ]));
  });

  it('refuses an unknown, foreign, deleted or disabled id with unknown_webhook at its pointer', async () => {
    const account = await newAccount('Unknown Webhooks Ltd');
    const stranger = await newAccount('Foreign Webhooks Ltd');
    const live = await registerWebhook(account.authorization);

    const disabled = await registerWebhook(
      account.authorization,
      false,
    );

    const foreign = await registerWebhook(stranger.authorization);
    const deleted = await registerWebhook(account.authorization);

    await subject.client.inject({
      method: 'DELETE',
      url: `/v1/webhooks/${deleted}`,
      headers: {
        authorization: account.authorization,
        'if-match': '"1"',
      },
    });

    for (const id of [
      'does-not-exist',
      foreign,
      deleted,
      disabled,
    ]) {
      const response = await submit(
        account.authorization,
        `unknown-${id}`,
        {
          ...SMS,
          webhook_ids: [
            live,
            id,
          ],
        },
      );

      expect(response.statusCode).toBe(422);

      expect(response.json()).toMatchObject({
        code: 'unknown_webhook',
        errors: [{ pointer: '/webhook_ids/1' }],
      });
    }

    expect(await rowCounts(account.accountId)).toEqual({
      messages: 0,
      outbox: 0,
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
  ])('refuses $name with 422 validation_failed', async ({ ids }) => {
    const account = await newAccount('Invalid Ids Ltd');

    const response = await submit(
      account.authorization,
      'invalid-ids',
      {
        ...SMS,
        webhook_ids: ids,
      },
    );

    expect(response.statusCode).toBe(422);

    expect(response.json()).toMatchObject({
      code: 'validation_failed',
      errors: [{ pointer: '/webhook_ids' }],
    });
  });

  it('replays the same key and ids, and refuses the key with other ids', async () => {
    const account = await newAccount('Replay Webhooks Ltd');
    const first = await registerWebhook(account.authorization);
    const second = await registerWebhook(account.authorization);

    const send = (ids: string[]) => submit(
      account.authorization,
      'replay-ids',
      {
        ...SMS,
        webhook_ids: ids,
      },
    );

    const original = await send([first]);
    const replay = await send([first]);
    const other = await send([second]);

    expect(replay.statusCode).toBe(201);
    expect(replay.body).toBe(original.body);
    expect(other.statusCode).toBe(422);
    expect(other.json()).toMatchObject({ code: 'idempotency_key_reused' });
  });

  it('checks the named webhooks once and before the transaction, not at all without ids, and reads the receivers once inside it', async () => {
    const account = await newAccount('Webhook Reads Ltd');
    const id = await registerWebhook(account.authorization);

    const unnamedStatements = recordStatements();

    await submit(
      account.authorization,
      'reads-unnamed',
    );

    expect(unnamedStatements().filter(isWebhookCheck)).toEqual([]);
    expect(unnamedStatements().filter(isReceiverRead)).toHaveLength(1);

    vi.restoreAllMocks();

    const namedStatements = recordStatements();

    await submit(
      account.authorization,
      'reads-named',
      {
        ...SMS,
        webhook_ids: [id],
      },
    );

    const statements = namedStatements();

    const checks = statements.flatMap((
      statement,
      index,
    ) => (isWebhookCheck(statement) ? [index] : []));

    const begin = statements.findIndex((statement) => statement.startsWith('BEGIN'));

    expect(checks).toHaveLength(1);
    expect(checks[0]).toBeLessThan(begin);
    expect(statements.filter(isReceiverRead)).toHaveLength(1);
    expect(statements.findIndex(isReceiverRead)).toBeGreaterThan(begin);
  });
});
