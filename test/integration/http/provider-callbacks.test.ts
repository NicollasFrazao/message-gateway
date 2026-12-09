import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import type { MessageKey } from '../../../src/application/ports.js';
import type { MessageEvent, MessageStatus } from '../../../src/domain/message.js';
import { hmacCallbackSignatures } from '../../../src/infrastructure/hmac-callback-signatures.js';
import { PostgresDeliveryUnitOfWork } from '../../../src/infrastructure/postgres-delivery-unit-of-work.js';
import { PostgresMessageRepository } from '../../../src/infrastructure/postgres-message-repository.js';
import { newMessage } from '../../support/messages.js';
import { testPool } from '../helpers.js';
import { CALLBACK_SECRET, CALLBACK_TOLERANCE_SECONDS, integrationApp, SIGNED_PROVIDER } from './setup.js';

const pool = testPool();

const subject = await integrationApp(
  pool,
  {
    // One request an address: a callback must not be counted against it.
    ipPolicy: {
      perSecond: 1,
      burst: 1,
    },
  },
);

const account = await subject.newAccount('Callbacks');
const messages = new PostgresMessageRepository(pool);
const deliveries = new PostgresDeliveryUnitOfWork(pool);

afterAll(async () => {
  await subject.app.close();
  await pool.end();
});

const CALLBACK_URL = `/v1/providers/${SIGNED_PROVIDER}/callbacks`;

/** Stores a new message of the account and moves it to `sent` through {@link SIGNED_PROVIDER}. */
async function storeSent(): Promise<{
  key: MessageKey;
  providerMessageId: string;
}> {
  const message = newMessage(account.account.id);
  const providerMessageId = `${SIGNED_PROVIDER}_${randomUUID()}`;

  await messages.insert(message);

  const key = {
    messageId: message.id,
    messageCreatedAt: message.acceptedAt,
  };

  await deliveries.run(async (scope) => {
    const loaded = await scope.load(key);

    loaded?.startAttempt(
      new Date(),
      SIGNED_PROVIDER,
    );

    loaded?.markSent(
      new Date(),
      providerMessageId,
    );

    if (loaded !== null) {
      await scope.save(loaded);
    }
  });

  return {
    key,
    providerMessageId,
  };
}

/** The status and the stored events of a message. */
async function stateOf(key: MessageKey): Promise<{
  status: MessageStatus | undefined;
  events: MessageEvent[];
}> {
  const { rows: [row] } = await pool.query<{ status: MessageStatus }>(
    'SELECT status FROM messages WHERE id = $1 AND created_at = $2',
    [
      key.messageId,
      key.messageCreatedAt,
    ],
  );

  const { rows: events } = await pool.query<MessageEvent>(
    `SELECT type, at, attempt, provider, reason
       FROM message_events
      WHERE message_id = $1 AND message_created_at = $2
      ORDER BY seq`,
    [
      key.messageId,
      key.messageCreatedAt,
    ],
  );

  return {
    status: row?.status,
    events,
  };
}

/** What a callback request may change from a correctly signed one. */
interface CallbackOptions {
  url?: string;
  secret?: string;
  timestamp?: number;
  /** The body the signature covers, when it differs from the one sent. */
  signedBody?: string;
  headers?: Record<string, string>;
}

/** Posts `rawBody` as a callback, signed with the provider's secret now unless `options` says otherwise. */
async function postCallback(
  rawBody: string,
  options: CallbackOptions = {},
) {
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);

  return subject.client.inject({
    method: 'POST',
    url: options.url ?? CALLBACK_URL,
    headers: {
      'content-type': 'application/json',
      'x-callback-timestamp': String(timestamp),
      'x-callback-signature': hmacCallbackSignatures.sign(
        options.secret ?? CALLBACK_SECRET,
        timestamp,
        options.signedBody ?? rawBody,
      ),
      ...options.headers,
    },
    payload: rawBody,
  });
}

/** The body of a callback, as a provider writes it. */
function reportOf(
  providerMessageId: string,
  status: 'delivered' | 'failed',
  reason?: string,
): string {
  return JSON.stringify({
    provider_message_id: providerMessageId,
    status,
    ...(reason === undefined ? {} : { reason }),
  });
}

describe('POST /v1/providers/{provider}/callbacks', () => {
  it('moves a sent message to delivered on a valid signature, with one new event, and answers 204', async () => {
    const sent = await storeSent();
    const before = await stateOf(sent.key);

    const response = await postCallback(reportOf(
      sent.providerMessageId,
      'delivered',
    ));

    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');

    const after = await stateOf(sent.key);

    expect(after.status).toBe('delivered');
    expect(after.events).toHaveLength(before.events.length + 1);

    expect(after.events.at(-1)).toMatchObject({
      type: 'delivered',
      attempt: 1,
      provider: SIGNED_PROVIDER,
      reason: null,
    });
  });

  it('moves a sent message to failed with the reason the provider gave', async () => {
    const sent = await storeSent();
    const before = await stateOf(sent.key);

    const response = await postCallback(reportOf(
      sent.providerMessageId,
      'failed',
      'handset_unreachable',
    ));

    expect(response.statusCode).toBe(204);

    const after = await stateOf(sent.key);

    expect(after.status).toBe('failed');
    expect(after.events).toHaveLength(before.events.length + 1);

    expect(after.events.at(-1)).toMatchObject({
      type: 'failed',
      reason: 'handset_unreachable',
    });
  });

  it('answers a duplicate callback 204 and leaves the events unchanged', async () => {
    const sent = await storeSent();

    const body = reportOf(
      sent.providerMessageId,
      'delivered',
    );

    expect((await postCallback(body)).statusCode).toBe(204);

    const afterFirst = await stateOf(sent.key);

    expect((await postCallback(body)).statusCode).toBe(204);
    expect(await stateOf(sent.key)).toEqual(afterFirst);
  });

  it('answers 204 and changes nothing for a callback on a delivered message', async () => {
    const sent = await storeSent();

    await postCallback(reportOf(
      sent.providerMessageId,
      'delivered',
    ));

    const delivered = await stateOf(sent.key);

    const response = await postCallback(reportOf(
      sent.providerMessageId,
      'failed',
    ));

    expect(response.statusCode).toBe(204);
    expect(await stateOf(sent.key)).toEqual(delivered);
  });

  it('answers 204 to an unknown provider message id', async () => {
    const response = await postCallback(reportOf(
      `${SIGNED_PROVIDER}_${randomUUID()}`,
      'delivered',
    ));

    expect(response.statusCode).toBe(204);
  });

  it('is public: no API key, no IP limit', async () => {
    const statuses: number[] = [];

    for (let request = 0; request < 3; request += 1) {
      const response = await postCallback(reportOf(
        `${SIGNED_PROVIDER}_${randomUUID()}`,
        'delivered',
      ));

      statuses.push(response.statusCode);
      expect(response.headers.ratelimit).toBeUndefined();
    }

    expect(statuses).toEqual([
      204,
      204,
      204,
    ]);
  });

  describe('refuses with 401 invalid_signature, changing nothing', () => {
    const now = (): number => Math.floor(Date.now() / 1000);

    it.each([
      [
        'a wrong secret',
        { secret: 'not-the-provider-secret-of-32-chars' },
      ],
      [
        'a tampered body',
        { signedBody: '{"provider_message_id":"other","status":"delivered"}' },
      ],
      [
        'a stale timestamp',
        { timestamp: now() - CALLBACK_TOLERANCE_SECONDS - 60 },
      ],
      [
        'a timestamp in the future',
        { timestamp: now() + CALLBACK_TOLERANCE_SECONDS + 60 },
      ],
      [
        'no signature',
        { headers: { 'x-callback-signature': '' } },
      ],
      [
        'a provider without a callback secret',
        { url: '/v1/providers/sms_backup/callbacks' },
      ],
    ])('%s', async (
      _case,
      options,
    ) => {
      const sent = await storeSent();
      const before = await stateOf(sent.key);

      const response = await postCallback(
        reportOf(
          sent.providerMessageId,
          'delivered',
        ),
        options,
      );

      expect(response.statusCode).toBe(401);
      expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
      expect(response.headers['www-authenticate']).toBeUndefined();
      expect(response.json()).toMatchObject({ code: 'invalid_signature' });
      expect(await stateOf(sent.key)).toEqual(before);
    });

    it('before the body is validated: a forged body off its schema is 401, not 422', async () => {
      const response = await postCallback(
        '{"unknown":true}',
        { secret: 'not-the-provider-secret-of-32-chars' },
      );

      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ code: 'invalid_signature' });
    });
  });

  it('answers 404 problem details to an unknown provider', async () => {
    const response = await postCallback(
      reportOf(
        'x',
        'delivered',
      ),
      { url: '/v1/providers/carrier_pigeon/callbacks' },
    );

    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.json()).toMatchObject({ code: 'not_found' });
  });

  it('answers 400 problem details to unreadable JSON', async () => {
    const response = await postCallback('{"provider_message_id":');

    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.json()).toMatchObject({ code: 'malformed_request' });
  });

  it('answers 422 to a signed body off its schema', async () => {
    const response = await postCallback(JSON.stringify({
      provider_message_id: 'x',
      status: 'bounced',
      extra: 1,
    }));

    expect(response.statusCode).toBe(422);

    expect(response.json<{ errors: { pointer: string }[] }>().errors.map((error) => error.pointer)).toEqual([
      '/extra',
      '/status',
    ]);
  });
});
