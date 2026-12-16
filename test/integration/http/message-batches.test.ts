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

/** Compares two texts, for a sort. */
function byText(
  left: string,
  right: string,
): number {
  return left.localeCompare(right);
}

/** Whether a statement is the check of the named ids, not the fan-out's read of the receivers (FOR SHARE). */
function isWebhookCheck(statement: unknown): boolean {
  return typeof statement === 'string' && statement.includes('FROM webhooks') && !statement.includes('FOR SHARE');
}

/** The `Authorization` of a new account's key, with a rate limit the large batches of these tests fit in. */
async function newAuthorization(name: string): Promise<string> {
  const created = await subject.newAccount(
    name,
    {
      perSecond: 10_000,
      burst: 10_000,
    },
  );

  return `Bearer ${created.apiKey}`;
}

/** An SMS to `recipient`, as a batch item or a single submission takes it. */
function sms(
  recipient: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    channel: 'sms',
    recipient,
    content: { text: 'Your code is 1234' },
    ...extra,
  };
}

const EMAIL = {
  channel: 'email',
  recipient: 'ana@example.com',
  content: {
    subject: 'Welcome',
    text: 'Hello',
  },
};

/** Sends `body` to `url` for `authorization`, under `key`. */
async function post(
  url: string,
  authorization: string,
  key: string,
  body: Record<string, unknown>,
) {
  return subject.client.inject({
    method: 'POST',
    url,
    headers: {
      authorization,
      'idempotency-key': key,
    },
    payload: body,
  });
}

/** Reads `url` for `authorization`. */
async function read(
  url: string,
  authorization: string,
) {
  return subject.client.inject({
    method: 'GET',
    url,
    headers: { authorization },
  });
}

interface BatchBody {
  id: string;
  item_count: number;
  accepted_count: number;
  replayed_count: number;
  rejected_count: number;
  invalid_count: number;
  results: {
    outcome: string;
    message_id: string | null;
    problem: {
      code: string;
      errors: { pointer: string }[];
    } | null;
  }[];
}

describe('POST /v1/message-batches against PostgreSQL', () => {
  it('answers each item with its outcome, and the batch and its messages read back', async () => {
    const authorization = await newAuthorization('Batch Ltd');

    await subject.client.inject({
      method: 'POST',
      url: '/v1/opt-outs',
      headers: { authorization },
      payload: {
        channel: 'sms',
        recipient: '+5511900000003',
      },
    });

    const single = await post(
      '/v1/messages',
      authorization,
      'earlier',
      sms('+5511900000002'),
    );

    const batchBody = {
      messages: [
        sms('+5511900000000'),
        sms('not a phone number'),
        sms(
          '+5511900000002',
          { idempotency_key: 'earlier' },
        ),
        sms('+5511900000003'),
        {
          ...EMAIL,
          idempotency_key: 'item-key',
        },
        sms(
          '+5511900000005',
          { idempotency_key: 'earlier' },
        ),
      ],
    };

    const created = await post(
      '/v1/message-batches',
      authorization,
      'batch-1',
      batchBody,
    );

    expect(created.statusCode).toBe(201);

    const batch = created.json<BatchBody>();

    expect(created.headers.location).toBe(`/v1/message-batches/${batch.id}`);

    expect(batch).toMatchObject({
      item_count: 6,
      accepted_count: 2,
      replayed_count: 1,
      rejected_count: 1,
      invalid_count: 2,
    });

    expect(batch.results.map((result) => result.outcome)).toEqual([
      'accepted',
      'invalid',
      'replayed',
      'rejected',
      'accepted',
      'invalid',
    ]);

    expect(batch.results[1]?.problem).toMatchObject({
      code: 'invalid_recipient',
      status: 422,
      errors: [{ pointer: '/messages/1/recipient' }],
    });

    expect(batch.results[5]?.problem).toMatchObject({
      code: 'idempotency_key_reused',
      errors: [{ pointer: '/messages/5/idempotency_key' }],
    });

    expect(batch.results[2]?.message_id).toBe(single.json<{ id: string }>().id);

    const readBack = await read(
      String(created.headers.location),
      authorization,
    );

    expect(readBack.statusCode).toBe(200);
    expect(readBack.body).toBe(created.body);

    const revalidated = await subject.client.inject({
      method: 'GET',
      url: String(created.headers.location),
      headers: {
        authorization,
        'if-none-match': String(readBack.headers.etag),
      },
    });

    expect(revalidated.statusCode).toBe(304);

    const listed = await read(
      `/v1/messages?batch_id=${batch.id}`,
      authorization,
    );

    const createdIds = [
      0,
      3,
      4,
    ].map((index) => String(batch.results[index]?.message_id));

    const listedIds = listed.json<{ data: { id: string }[] }>().data.map((message) => message.id);

    expect(listedIds.toSorted(byText)).toEqual(createdIds.toSorted(byText));

    const replay = await post(
      '/v1/message-batches',
      authorization,
      'batch-1',
      batchBody,
    );

    expect(replay.statusCode).toBe(201);
    expect(replay.body).toBe(created.body);

    const itemReplayedAlone = await post(
      '/v1/messages',
      authorization,
      'item-key',
      EMAIL,
    );

    expect(itemReplayedAlone.statusCode).toBe(201);
    expect(itemReplayedAlone.json<{ id: string }>().id).toBe(batch.results[4]?.message_id);
  });

  it('refuses the batch key with another body with 422, and keeps it apart from message keys', async () => {
    const authorization = await newAuthorization('Batch Keys Ltd');

    await post(
      '/v1/messages',
      authorization,
      'shared',
      sms('+5511900000010'),
    );

    const first = await post(
      '/v1/message-batches',
      authorization,
      'shared',
      { messages: [sms('+5511900000011')] },
    );

    const other = await post(
      '/v1/message-batches',
      authorization,
      'shared',
      { messages: [sms('+5511900000012')] },
    );

    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ accepted_count: 1 });
    expect(other.statusCode).toBe(422);
    expect(other.json()).toMatchObject({ code: 'idempotency_key_reused' });
  });

  it('refuses 1001 items, no item, and a missing key, with nothing stored', async () => {
    const authorization = await newAuthorization('Batch Limits Ltd');

    const tooMany = await post(
      '/v1/message-batches',
      authorization,
      'too-many',
      {
        messages: Array.from(
          { length: 1001 },
          (
            _item,
            index,
          ) => sms(`+55117${String(index).padStart(
            8,
            '0',
          )}`),
        ),
      },
    );

    const none = await post(
      '/v1/message-batches',
      authorization,
      'none',
      { messages: [] },
    );

    const missingKey = await subject.client.inject({
      method: 'POST',
      url: '/v1/message-batches',
      headers: { authorization },
      payload: { messages: [sms('+5511900000020')] },
    });

    expect(tooMany.statusCode).toBe(422);

    expect(tooMany.json()).toMatchObject({
      code: 'validation_failed',
      errors: [{ pointer: '/messages' }],
    });

    expect(none.statusCode).toBe(422);
    expect(missingKey.statusCode).toBe(400);
    expect(missingKey.json()).toMatchObject({ code: 'idempotency_key_missing' });

    const { rows: [row] } = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM messages WHERE recipient LIKE '+55117%'");

    expect(row?.count).toBe(0);
  });

  it('writes each table with one INSERT, however many items the batch holds', async () => {
    const authorization = await newAuthorization('Batch Inserts Ltd');

    const query = vi.spyOn(
      pg.Client.prototype,
      'query',
    );

    const response = await post(
      '/v1/message-batches',
      authorization,
      'counted',
      {
        messages: Array.from(
          { length: 50 },
          (
            _item,
            index,
          ) => sms(
            `+55118${String(index).padStart(
              8,
              '0',
            )}`,
            { idempotency_key: `counted-${index}` },
          ),
        ),
      },
    );

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ accepted_count: 50 });

    const inserts = query.mock.calls
      .map(([statement]) => (typeof statement === 'string' ? statement : ''))
      .flatMap((statement) => /INSERT INTO (\w+)/u.exec(statement)?.[1] ?? [])
      .toSorted(byText);

    expect(inserts).toEqual([
      'idempotency_keys',
      'message_batches',
      'message_events',
      'messages',
      'outbox',
    ]);
  });

  it('answers 404 to another account and for an unknown id', async () => {
    const mine = await newAuthorization('Batch Owner Ltd');
    const theirs = await newAuthorization('Batch Stranger Ltd');

    const created = await post(
      '/v1/message-batches',
      mine,
      'private',
      { messages: [sms('+5511900000030')] },
    );

    const other = await read(
      String(created.headers.location),
      theirs,
    );

    const unknown = await read(
      '/v1/message-batches/does-not-exist',
      mine,
    );

    expect(other.statusCode).toBe(404);
    expect(unknown.statusCode).toBe(404);
  });
});

describe('POST /v1/message-batches with webhook_ids against PostgreSQL', () => {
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
        url: 'https://hooks.example.com/batches',
        enabled,
      },
    });

    return response.json<{ id: string }>().id;
  }

  it('makes an item with an unusable id invalid at its pointer, and accepts the others with their ids', async () => {
    const authorization = await newAuthorization('Batch Webhooks Ltd');
    const live = await registerWebhook(authorization);

    const disabled = await registerWebhook(
      authorization,
      false,
    );

    const query = vi.spyOn(
      pg.Client.prototype,
      'query',
    );

    const response = await post(
      '/v1/message-batches',
      authorization,
      'batch-webhooks',
      {
        messages: [
          sms(
            '+5511900000001',
            { webhook_ids: [live] },
          ),
          sms(
            '+5511900000002',
            {
              webhook_ids: [
                live,
                disabled,
              ],
            },
          ),
          sms('+5511900000003'),
        ],
      },
    );

    const statements = query.mock.calls.map(([statement]) => (typeof statement === 'string' ? statement : ''));

    const reads = statements.flatMap((
      statement,
      index,
    ) => (isWebhookCheck(statement) ? [index] : []));

    expect(reads).toHaveLength(1);
    expect(reads[0]).toBeLessThan(statements.findIndex((statement) => statement.startsWith('BEGIN')));

    expect(response.statusCode).toBe(201);

    const body = response.json<BatchBody>();

    expect(body).toMatchObject({
      accepted_count: 2,
      invalid_count: 1,
    });

    expect(body.results[1]).toMatchObject({
      outcome: 'invalid',
      message_id: null,
      problem: {
        code: 'unknown_webhook',
        errors: [{ pointer: '/messages/1/webhook_ids/1' }],
      },
    });

    const first = await read(
      `/v1/messages/${String(body.results[0]?.message_id)}`,
      authorization,
    );

    const third = await read(
      `/v1/messages/${String(body.results[2]?.message_id)}`,
      authorization,
    );

    expect(first.json()).toMatchObject({ webhook_ids: [live] });
    expect(third.json()).toMatchObject({ webhook_ids: null });
  });

  it('checks no webhook id when no item names one', async () => {
    const authorization = await newAuthorization('Batch No Webhooks Ltd');

    const query = vi.spyOn(
      pg.Client.prototype,
      'query',
    );

    const response = await post(
      '/v1/message-batches',
      authorization,
      'batch-no-webhooks',
      { messages: [sms('+5511900000004')] },
    );

    expect(response.statusCode).toBe(201);

    expect(query.mock.calls.filter(([statement]) => isWebhookCheck(statement))).toEqual([]);
  });

  it('refuses an item with an empty, oversized or repeated list with 422 validation_failed', async () => {
    const authorization = await newAuthorization('Batch Invalid Ids Ltd');

    const response = await post(
      '/v1/message-batches',
      authorization,
      'batch-invalid-ids',
      {
        messages: [
          sms(
            '+5511900000005',
            { webhook_ids: [] },
          ),
          sms(
            '+5511900000006',
            {
              webhook_ids: Array.from(
                { length: 11 },
                (
                  _item,
                  index,
                ) => `wh-${index}`,
              ),
            },
          ),
          sms(
            '+5511900000007',
            {
              webhook_ids: [
                'wh-1',
                'wh-1',
              ],
            },
          ),
        ],
      },
    );

    expect(response.statusCode).toBe(422);

    expect(response.json()).toMatchObject({
      code: 'validation_failed',
      errors: [
        { pointer: '/messages/0/webhook_ids' },
        { pointer: '/messages/1/webhook_ids' },
        { pointer: '/messages/2/webhook_ids' },
      ],
    });
  });
});

describe('POST /v1/message-batches with expires_at against PostgreSQL', () => {
  it('makes an item whose expiry is not after its due time invalid at its pointer, and accepts the others with theirs', async () => {
    const authorization = await newAuthorization('Batch Expiry Ltd');
    const expiresAt = new Date(Date.now() + 3_600_000);

    const response = await post(
      '/v1/message-batches',
      authorization,
      'batch-expiry',
      {
        messages: [
          sms(
            '+5511900000011',
            { expires_at: expiresAt.toISOString() },
          ),
          sms(
            '+5511900000012',
            { expires_at: '2026-01-01T00:00:00-03:00' },
          ),
          sms(
            '+5511900000013',
            {
              scheduled_at: '2030-01-01T12:00:00Z',
              expires_at: '2030-01-01T11:00:00Z',
            },
          ),
        ],
      },
    );

    expect(response.statusCode).toBe(201);

    const body = response.json<BatchBody>();

    expect(body).toMatchObject({
      accepted_count: 1,
      invalid_count: 2,
    });

    for (const index of [
      1,
      2,
    ]) {
      expect(body.results[index]).toMatchObject({
        outcome: 'invalid',
        message_id: null,
        problem: {
          code: 'validation_failed',
          errors: [{ pointer: `/messages/${index}/expires_at` }],
        },
      });
    }

    const accepted = await read(
      `/v1/messages/${String(body.results[0]?.message_id)}`,
      authorization,
    );

    expect(accepted.json()).toMatchObject({ expires_at: expiresAt.toISOString() });
  });

  it('replays an item key with the same expiry, and makes it invalid with another', async () => {
    const authorization = await newAuthorization('Batch Expiry Keys Ltd');
    const expiresAt = new Date(Date.now() + 3_600_000);

    const single = await post(
      '/v1/messages',
      authorization,
      'item-expiry',
      sms(
        '+5511900000014',
        { expires_at: expiresAt.toISOString() },
      ),
    );

    const response = await post(
      '/v1/message-batches',
      authorization,
      'batch-expiry-keys',
      {
        messages: [
          sms(
            '+5511900000014',
            {
              expires_at: expiresAt.toISOString(),
              idempotency_key: 'item-expiry',
            },
          ),
          sms(
            '+5511900000014',
            {
              expires_at: new Date(expiresAt.getTime() + 60_000).toISOString(),
              idempotency_key: 'item-expiry',
            },
          ),
        ],
      },
    );

    const body = response.json<BatchBody>();

    expect(body.results[0]).toMatchObject({
      outcome: 'replayed',
      message_id: single.json<{ id: string }>().id,
    });

    expect(body.results[1]).toMatchObject({
      outcome: 'invalid',
      problem: {
        code: 'idempotency_key_reused',
        errors: [{ pointer: '/messages/1/idempotency_key' }],
      },
    });
  });
});
