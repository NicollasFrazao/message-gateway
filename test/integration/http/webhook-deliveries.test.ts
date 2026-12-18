import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { deliveredPayload } from '../../contract/webhook-delivery-queue.contract.js';
import { testPool } from '../helpers.js';
import { integrationApp } from './setup.js';

const pool = testPool();

const subject = await integrationApp(pool);

afterAll(async () => {
  await subject.app.close();
  await pool.end();
});

type Headers = Record<string, string>;

/** A delivery as the API answers it, without its attempts. */
interface DeliverySummaryBody {
  id: string;
  webhook_id: string;
  event_id: string;
  event_type: string;
  status: string;
  attempts: number;
  last_status_code: number | null;
  reason: string | null;
  available_at: string;
  created_at: string;
  updated_at: string;
}

/** A delivery as the API answers it alone. */
interface DeliveryBody extends DeliverySummaryBody {
  attempt_history: {
    number: number;
    at: string;
    status_code: number | null;
    reason: string | null;
    duration_ms: number;
  }[];
}

interface PageBody {
  data: DeliverySummaryBody[];
  next_cursor: string | null;
}

/** A new account, its `Authorization` and one webhook of it. */
interface Owner {
  accountId: string;
  headers: Headers;
  webhookId: string;
}

const CREATED_AT = new Date('2026-12-10T10:00:00.000Z');

async function newWebhook(headers: Headers): Promise<string> {
  const response = await subject.client.inject({
    method: 'POST',
    url: '/v1/webhooks',
    headers,
    payload: { url: `https://hooks.example.com/${randomUUID()}` },
  });

  expect(response.statusCode).toBe(201);

  return response.json<{ id: string }>().id;
}

async function newOwner(name: string): Promise<Owner> {
  const created = await subject.newAccount(name);
  const headers = { authorization: `Bearer ${created.apiKey}` };

  return {
    accountId: created.account.id,
    headers,
    webhookId: await newWebhook(headers),
  };
}

interface DeliveryShape {
  status?: string;
  eventType?: string;
  attempts?: number;
  createdAt?: Date;
  webhookId?: string;
}

/** Inserts a delivery of `owner`'s webhook with raw SQL, as the dispatcher would have left it, and gives its id. */
async function seedDelivery(
  owner: Owner,
  shape: DeliveryShape = {},
): Promise<string> {
  const id = `whd-${randomUUID()}`;
  const eventId = `evt-${randomUUID()}`;
  const messageId = `msg-${randomUUID()}`;
  const createdAt = shape.createdAt ?? CREATED_AT;
  const status = shape.status ?? 'failed';

  await pool.query(
    `INSERT INTO webhook_deliveries (id, account_id, webhook_id, event_id, event_type, message_id,
                                     message_created_at, payload, attempts, available_at, status,
                                     last_status_code, reason, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $7, $10, $11, $12, $7, $7)`,
    [
      id,
      owner.accountId,
      shape.webhookId ?? owner.webhookId,
      eventId,
      shape.eventType ?? 'message.delivered',
      messageId,
      createdAt,
      deliveredPayload(
        eventId,
        messageId,
      ),
      shape.attempts ?? 0,
      status,
      status === 'failed' ? 503 : null,
      status === 'failed' ? 'attempts_exhausted' : null,
    ],
  );

  return id;
}

async function seedAttempt(
  deliveryId: string,
  attempt: number,
): Promise<void> {
  await pool.query(
    `INSERT INTO webhook_delivery_attempts (delivery_id, attempt, at, status_code, reason, duration_ms)
     VALUES ($1, $2, $3, 503, 'http_503', $4)`,
    [
      deliveryId,
      attempt,
      new Date(CREATED_AT.getTime() + attempt * 60_000),
      100 + attempt,
    ],
  );
}

async function listDeliveries(
  owner: Owner,
  query = '',
  headers: Headers = {},
) {
  return subject.client.inject({
    method: 'GET',
    url: `/v1/webhooks/${owner.webhookId}/deliveries${query}`,
    headers: {
      ...owner.headers,
      ...headers,
    },
  });
}

async function getDelivery(
  headers: Headers,
  webhookId: string,
  deliveryId: string,
  extra: Headers = {},
) {
  return subject.client.inject({
    method: 'GET',
    url: `/v1/webhooks/${webhookId}/deliveries/${deliveryId}`,
    headers: {
      ...headers,
      ...extra,
    },
  });
}

async function attemptDelivery(
  headers: Headers,
  webhookId: string,
  deliveryId: string,
) {
  return subject.client.inject({
    method: 'POST',
    url: `/v1/webhooks/${webhookId}/deliveries/${deliveryId}/attempts`,
    headers,
  });
}

describe('GET /v1/webhooks/{id}/deliveries against PostgreSQL', () => {
  it('lists newest first, page by page, with Link and next_cursor', async () => {
    const owner = await newOwner('List Ltd');
    const ids: string[] = [];

    for (let index = 0; index < 3; index += 1) {
      ids.push(await seedDelivery(
        owner,
        { createdAt: new Date(CREATED_AT.getTime() + index * 1000) },
      ));
    }

    const first = await listDeliveries(
      owner,
      '?limit=2',
    );

    expect(first.statusCode).toBe(200);

    const firstPage = first.json<PageBody>();

    expect(firstPage.data.map((delivery) => delivery.id)).toEqual([
      ids[2],
      ids[1],
    ]);

    expect(firstPage.data[0]).toMatchObject({
      webhook_id: owner.webhookId,
      event_type: 'message.delivered',
      status: 'failed',
      attempts: 0,
      last_status_code: 503,
      reason: 'attempts_exhausted',
    });

    expect(firstPage.data[0]).not.toHaveProperty('attempt_history');
    expect(firstPage.next_cursor).not.toBeNull();

    expect(first.headers.link).toBe(`</v1/webhooks/${owner.webhookId}/deliveries?limit=2&cursor=${firstPage.next_cursor ?? ''}>; rel="next"`);

    const second = await listDeliveries(
      owner,
      `?limit=2&cursor=${firstPage.next_cursor ?? ''}`,
    );

    const secondPage = second.json<PageBody>();

    expect(secondPage.data.map((delivery) => delivery.id)).toEqual([ids[0]]);
    expect(secondPage.next_cursor).toBeNull();
    expect(second.headers.link).toBeUndefined();
  });

  it('filters by status and by event', async () => {
    const owner = await newOwner('Filter Ltd');
    const failed = await seedDelivery(owner);

    const delivered = await seedDelivery(
      owner,
      { status: 'delivered' },
    );

    const sent = await seedDelivery(
      owner,
      {
        status: 'delivered',
        eventType: 'message.sent',
      },
    );

    const byStatus = await listDeliveries(
      owner,
      '?status=failed',
    );

    expect(byStatus.json<PageBody>().data.map((delivery) => delivery.id)).toEqual([failed]);

    const byEvent = await listDeliveries(
      owner,
      '?event=message.sent',
    );

    expect(byEvent.json<PageBody>().data.map((delivery) => delivery.id)).toEqual([sent]);

    const byBoth = await listDeliveries(
      owner,
      '?status=delivered&event=message.delivered',
    );

    expect(byBoth.json<PageBody>().data.map((delivery) => delivery.id)).toEqual([delivered]);
  });

  it('carries a weak ETag and answers 304 to an If-None-Match that holds it', async () => {
    const owner = await newOwner('ETag List Ltd');

    await seedDelivery(owner);

    const response = await listDeliveries(owner);
    const etag = response.headers.etag;

    expect(etag).toMatch(/^W\/"/u);

    const revalidated = await listDeliveries(
      owner,
      '',
      { 'if-none-match': String(etag) },
    );

    expect(revalidated.statusCode).toBe(304);
    expect(revalidated.body).toBe('');
  });

  it.each([
    [
      'status',
      'lost',
    ],
    [
      'event',
      'message.lost',
    ],
  ])('answers 422 at /%s for an invalid %s', async (
    parameter,
    value,
  ) => {
    const owner = await newOwner(`Invalid ${parameter} Ltd`);

    const response = await listDeliveries(
      owner,
      `?${parameter}=${value}`,
    );

    expect(response.statusCode).toBe(422);
    expect(response.json<{ errors: { pointer: string }[] }>().errors.map((error) => error.pointer)).toEqual([`/${parameter}`]);
  });

  it('answers 404 for another account\'s webhook and for a deleted one', async () => {
    const owner = await newOwner('List Owner Ltd');
    const stranger = await newOwner('List Stranger Ltd');

    const foreign = await listDeliveries({
      ...stranger,
      webhookId: owner.webhookId,
    });

    expect(foreign.statusCode).toBe(404);

    const deleted = await subject.client.inject({
      method: 'DELETE',
      url: `/v1/webhooks/${owner.webhookId}`,
      headers: {
        ...owner.headers,
        'if-match': '"1"',
      },
    });

    expect(deleted.statusCode).toBe(204);
    expect((await listDeliveries(owner)).statusCode).toBe(404);
  });
});

describe('GET /v1/webhooks/{id}/deliveries/{delivery_id} against PostgreSQL', () => {
  it('answers the delivery with its attempt history, oldest first, and a weak ETag', async () => {
    const owner = await newOwner('Read Ltd');

    const id = await seedDelivery(
      owner,
      { attempts: 2 },
    );

    await seedAttempt(
      id,
      2,
    );

    await seedAttempt(
      id,
      1,
    );

    const response = await getDelivery(
      owner.headers,
      owner.webhookId,
      id,
    );

    expect(response.statusCode).toBe(200);

    const body = response.json<DeliveryBody>();

    expect(body).toMatchObject({
      id,
      webhook_id: owner.webhookId,
      status: 'failed',
      attempts: 2,
      created_at: CREATED_AT.toISOString(),
    });

    expect(body.attempt_history).toEqual([
      {
        number: 1,
        at: '2026-12-10T10:01:00.000Z',
        status_code: 503,
        reason: 'http_503',
        duration_ms: 101,
      },
      {
        number: 2,
        at: '2026-12-10T10:02:00.000Z',
        status_code: 503,
        reason: 'http_503',
        duration_ms: 102,
      },
    ]);

    const etag = String(response.headers.etag);

    expect(etag).toMatch(/^W\/"/u);

    const revalidated = await getDelivery(
      owner.headers,
      owner.webhookId,
      id,
      { 'if-none-match': etag },
    );

    expect(revalidated.statusCode).toBe(304);
  });

  it('answers the same 404 as an unknown id through another webhook, another account and a deleted webhook', async () => {
    const owner = await newOwner('Scope Ltd');
    const stranger = await newOwner('Scope Stranger Ltd');
    const sibling = await newWebhook(owner.headers);
    const id = await seedDelivery(owner);

    const unknown = await getDelivery(
      owner.headers,
      owner.webhookId,
      `whd-${randomUUID()}`,
    );

    expect(unknown.statusCode).toBe(404);

    const { detail } = unknown.json<{ detail: string }>();

    const throughSibling = await getDelivery(
      owner.headers,
      sibling,
      id,
    );

    const throughStranger = await getDelivery(
      stranger.headers,
      owner.webhookId,
      id,
    );

    await subject.client.inject({
      method: 'DELETE',
      url: `/v1/webhooks/${owner.webhookId}`,
      headers: {
        ...owner.headers,
        'if-match': '*',
      },
    });

    const afterDelete = await getDelivery(
      owner.headers,
      owner.webhookId,
      id,
    );

    for (const response of [
      throughSibling,
      throughStranger,
      afterDelete,
    ]) {
      expect(response.statusCode).toBe(404);

      expect(response.json()).toMatchObject({
        code: 'not_found',
        detail,
      });
    }
  });
});

describe('POST /v1/webhooks/{id}/deliveries/{delivery_id}/attempts against PostgreSQL', () => {
  it('answers 202 with Location and the delivery, pending and due now, and renews its limit and deadline', async () => {
    const owner = await newOwner('Attempt Ltd');

    const id = await seedDelivery(
      owner,
      { attempts: 6 },
    );

    const before = Date.now();

    const response = await attemptDelivery(
      owner.headers,
      owner.webhookId,
      id,
    );

    expect(response.statusCode).toBe(202);
    expect(response.headers.location).toBe(`/v1/webhooks/${owner.webhookId}/deliveries/${id}`);

    const body = response.json<DeliveryBody>();

    expect(body).toMatchObject({
      id,
      status: 'pending',
      attempts: 6,
      last_status_code: 503,
    });

    expect(Date.parse(body.available_at)).toBeGreaterThanOrEqual(before - 1000);

    const { rows } = await pool.query<{
      attempt_limit: number;
      deadline_at: Date;
    }>(
      'SELECT attempt_limit, deadline_at FROM webhook_deliveries WHERE id = $1',
      [id],
    );

    expect(rows[0]?.attempt_limit).toBe(7);
    expect(rows[0]?.deadline_at.getTime()).toBe(Date.parse(body.available_at) + 86_400_000);

    const read = await getDelivery(
      owner.headers,
      owner.webhookId,
      id,
    );

    expect(read.json<DeliveryBody>().status).toBe('pending');
  });

  it('answers 409 delivery_not_failed for a delivered delivery, and for one already attempted again', async () => {
    const owner = await newOwner('Conflict Ltd');

    const delivered = await seedDelivery(
      owner,
      { status: 'delivered' },
    );

    const response = await attemptDelivery(
      owner.headers,
      owner.webhookId,
      delivered,
    );

    expect(response.statusCode).toBe(409);

    expect(response.json()).toMatchObject({
      type: 'urn:message-gateway:problem:delivery_not_failed',
      code: 'delivery_not_failed',
      detail: 'only a failed delivery can be attempted again; this one is delivered',
    });

    const failed = await seedDelivery(owner);

    expect((await attemptDelivery(
      owner.headers,
      owner.webhookId,
      failed,
    )).statusCode).toBe(202);

    const again = await attemptDelivery(
      owner.headers,
      owner.webhookId,
      failed,
    );

    expect(again.statusCode).toBe(409);
    expect(again.json<{ detail: string }>().detail).toBe('only a failed delivery can be attempted again; this one is pending');
  });

  it('answers 404 through another webhook, another account and a deleted webhook, and leaves the delivery failed', async () => {
    const owner = await newOwner('Attempt Scope Ltd');
    const stranger = await newOwner('Attempt Stranger Ltd');
    const sibling = await newWebhook(owner.headers);
    const id = await seedDelivery(owner);

    expect((await attemptDelivery(
      owner.headers,
      sibling,
      id,
    )).statusCode).toBe(404);

    expect((await attemptDelivery(
      stranger.headers,
      owner.webhookId,
      id,
    )).statusCode).toBe(404);

    await subject.client.inject({
      method: 'DELETE',
      url: `/v1/webhooks/${owner.webhookId}`,
      headers: {
        ...owner.headers,
        'if-match': '*',
      },
    });

    expect((await attemptDelivery(
      owner.headers,
      owner.webhookId,
      id,
    )).statusCode).toBe(404);

    const { rows } = await pool.query<{ status: string }>(
      'SELECT status FROM webhook_deliveries WHERE id = $1',
      [id],
    );

    expect(rows[0]?.status).toBe('failed');
  });
});
