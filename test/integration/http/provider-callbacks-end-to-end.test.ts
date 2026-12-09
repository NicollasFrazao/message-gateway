import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { deliverMessage } from '../../../src/application/deliver-message.js';
import { hmacCallbackSignatures } from '../../../src/infrastructure/hmac-callback-signatures.js';
import type { CallbackSender } from '../../../src/infrastructure/providers/callback-sender.js';
import { FetchCallbackSender } from '../../../src/infrastructure/providers/fetch-callback-sender.js';
import { SimulatedProvider } from '../../../src/infrastructure/providers/simulated-provider.js';
import { FakeClock, ManualTimer, nextTurn } from '../../support/fakes.js';
import { deliveryDependencies } from '../delivery-fixture.js';
import { testPool } from '../helpers.js';
import { CALLBACK_SECRET, integrationApp, SIGNED_PROVIDER } from './setup.js';

const LATENCY_MS = 50;
const CALLBACK_DELAY_MS = 1000;

const pool = testPool();
const subject = await integrationApp(pool);

await subject.app.listen({
  host: '127.0.0.1',
  port: 0,
});

const baseUrl = `http://127.0.0.1:${(subject.app.server.address() as AddressInfo).port}`;

afterAll(async () => {
  await subject.app.close();
  await pool.end();
});

describe('a simulated provider calling back the API over HTTP', () => {
  it('moves a message submitted through the API to delivered, with its events', async () => {
    const created = await subject.newAccount('Callback End To End');
    const authorization = `Bearer ${created.apiKey}`;

    const submitted = await subject.client.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        authorization,
        'idempotency-key': 'end-to-end',
      },
      payload: {
        channel: 'sms',
        recipient: '+55 11 98765-4321',
        content: { text: 'Your code is 1234' },
      },
    });

    expect(submitted.statusCode).toBe(201);

    const messageId = submitted.json<{ id: string }>().id;

    const { rows: [stored] } = await pool.query<{ created_at: Date }>(
      'SELECT created_at FROM messages WHERE id = $1',
      [messageId],
    );

    // The callback's timestamp must be near the API's system clock, so fake time starts at the real now.
    const clock = new FakeClock(new Date());
    const timer = new ManualTimer();
    const errors: Error[] = [];
    const callbacks: Promise<void>[] = [];

    const http = new FetchCallbackSender({
      baseUrl,
      signatures: hmacCallbackSignatures,
      clock,
      onError: (error) => errors.push(error),
    });

    const sender: CallbackSender = {
      send: async (callback) => {
        const sending = http.send(callback);

        callbacks.push(sending);

        return sending;
      },
    };

    const provider = new SimulatedProvider({
      name: SIGNED_PROVIDER,
      channel: 'sms',
      latency: {
        kind: 'fixed',
        ms: LATENCY_MS,
      },
      retryableRate: 0,
      permanentRate: 0,
      rateLimitPerSecond: 1000,
      seed: 1,
      clock,
      timer,
      callback: {
        deliveredRate: 1,
        delayMs: CALLBACK_DELAY_MS,
      },
      callbackSecret: CALLBACK_SECRET,
      callbackSender: sender,
    });

    const delivering = deliverMessage(
      deliveryDependencies({
        pool,
        clock,
        timer,
        providers: [provider],
      }),
      {
        messageId,
        messageCreatedAt: stored?.created_at ?? new Date(),
        partitionKey: created.account.id,
        attempts: 0,
        leaseExpiresAt: new Date(clock.now().getTime() + 60_000),
      },
    );

    await timer.waitingFor(LATENCY_MS);
    timer.fire();

    await expect(delivering).resolves.toEqual({ kind: 'ack' });

    const read = async () => subject.client.inject({
      method: 'GET',
      url: `/v1/messages/${messageId}`,
      headers: { authorization },
    });

    expect((await read()).json()).toMatchObject({ status: 'sent' });
    expect(callbacks).toHaveLength(0);

    await timer.waitingFor(CALLBACK_DELAY_MS);
    clock.advance(CALLBACK_DELAY_MS);
    timer.fire();

    await nextTurn();
    expect(callbacks).toHaveLength(1);
    await Promise.all(callbacks);

    expect(errors).toEqual([]);

    const delivered = await read();

    expect(delivered.statusCode).toBe(200);

    const body = delivered.json<{
      status: string;
      events: {
        type: string;
        provider: string | null;
      }[];
    }>();

    expect(body.status).toBe('delivered');

    expect(body.events.map((event) => event.type)).toEqual([
      'accepted',
      'queued',
      'sending',
      'sent',
      'delivered',
    ]);

    expect(body.events.at(-1)).toMatchObject({ provider: SIGNED_PROVIDER });
  });
});
