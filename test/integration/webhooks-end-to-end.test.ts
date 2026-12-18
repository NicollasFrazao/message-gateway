import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import {
  dispatchWebhookDeliveries,
  type WebhookDispatchDependencies,
} from '../../src/application/dispatch-webhook-deliveries.js';
import type { ConsumeSummary } from '../../src/application/ports.js';
import { WEBHOOK_DELIVERY_DEADLINE_MS } from '../../src/domain/webhook-delivery.js';
import { createPool } from '../../src/infrastructure/database.js';
import { hmacCallbackSignatures } from '../../src/infrastructure/hmac-callback-signatures.js';
import { hmacWebhookSignatures } from '../../src/infrastructure/hmac-webhook-signatures.js';
import { HttpWebhookSender } from '../../src/infrastructure/http-webhook-sender.js';
import { migrate } from '../../src/infrastructure/migrate.js';
import { PostgresWebhookDeliveryQueue } from '../../src/infrastructure/postgres-webhook-delivery-queue.js';
import { PostgresWebhookDispatchReader } from '../../src/infrastructure/postgres-webhook-repository.js';
import type { ProviderCallback } from '../../src/infrastructure/providers/callback-sender.js';
import { FetchCallbackSender } from '../../src/infrastructure/providers/fetch-callback-sender.js';
import { SimulatedProvider } from '../../src/infrastructure/providers/simulated-provider.js';
import { verify } from '../../src/webhook-verify.js';
import { QUEUE_TIMING } from '../contract/message-queue.contract.js';
import { FakeClock, ManualTimer, RecordingMetrics } from '../support/fakes.js';
import { startDrain, stopDrain, until, untilDrained } from './delivery-fixture.js';
import { createScratchDatabase, testPool } from './helpers.js';
import { CALLBACK_SECRET, integrationApp, SIGNED_PROVIDER } from './http/setup.js';

// The dispatcher and the drain claim every due row of their database, so this file has one of its own.
const admin = testPool();
const scratch = await createScratchDatabase(admin);

const pool = createPool(
  scratch.url,
  6,
);

await migrate(pool);

// One clock for the API, the drain and the dispatcher, started at the real now: the callbacks' and the
// deliveries' signatures are checked against it, and the rows each writes are due on it.
const clock = new FakeClock(new Date());

const subject = await integrationApp(
  pool,
  {
    clock,
    allowLocalhost: true,
  },
);

await subject.app.listen({
  host: '127.0.0.1',
  port: 0,
});

const baseUrl = `http://127.0.0.1:${(subject.app.server.address() as AddressInfo).port}`;

/** A request the receiver got, and the status it answered. */
interface Received {
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
  readonly status: number;
}

const received: Received[] = [];

/** The events B has answered 503 to once already. */
const refusedByB = new Set<string>();

/** What C answers: 400 until the manual attempt's case switches it. */
let statusOfC = 400;

/** The status the receiver answers a request on `path` for event `eventId`. */
function statusFor(
  path: string,
  eventId: string,
): number {
  if (path === '/b') {
    if (refusedByB.has(eventId)) {
      return 200;
    }

    refusedByB.add(eventId);

    return 503;
  }

  return path === '/c' ? statusOfC : 200;
}

const receiver: Server = createServer((
  request,
  response,
) => {
  let body = '';

  request.setEncoding('utf8');

  request.on(
    'data',
    (chunk: string) => {
      body += chunk;
    },
  );

  request.on(
    'end',
    () => {
      const path = request.url ?? '';

      const status = statusFor(
        path,
        String(request.headers['x-webhook-id']),
      );

      received.push({
        path,
        headers: request.headers,
        body,
        status,
      });

      response.statusCode = status;
      response.end();
    },
  );
});

await new Promise<void>((resolve) => {
  receiver.listen(
    0,
    '127.0.0.1',
    resolve,
  );
});

const receiverPort = (receiver.address() as AddressInfo).port;

afterAll(async () => {
  receiver.closeAllConnections();

  await new Promise((resolve) => {
    receiver.close(resolve);
  });

  await subject.app.close();
  await pool.end();
  await scratch.drop();
  await admin.end();
});

/** A webhook registered through the API, by its letter. */
interface Registered {
  readonly id: string;
  readonly secret: string;
  readonly path: string;
}

/** The dispatcher over the real queue, reader, signatures and sender, on the test's clock. */
function dispatcher(): () => Promise<ConsumeSummary> {
  const timer = new ManualTimer();

  const queue = new PostgresWebhookDeliveryQueue(
    pool,
    {
      ...QUEUE_TIMING,
      clock,
      timer,
    },
  );

  const dependencies: WebhookDispatchDependencies = {
    webhooks: new PostgresWebhookDispatchReader(pool),
    sender: new HttpWebhookSender({
      timeoutMs: 5000,
      allowLocalhostLoopback: true,
      lookup: (hostname) => Promise.resolve(hostname === 'localhost' ? ['127.0.0.1'] : []),
      clock,
    }),
    signatures: hmacWebhookSignatures,
    clock,
    metrics: new RecordingMetrics(),
    retryPolicy: {
      baseDelayMs: 1000,
      maxDelayMs: 3_600_000,
      maxAttempts: 10,
    },
    random: () => 0.5,
    disabledRetryDelayMs: 60_000,
    failureRetryDelayMs: 5000,
    onDeliveryFailed: (
      _delivery,
      error,
    ) => {
      throw error;
    },
  };

  // One round claims every due delivery as one batch, then stops once their verdicts are settled; a
  // round that finds nothing due stops at its first idle poll.
  return async () => {
    const controller = new AbortController();

    void timer.waitingFor(QUEUE_TIMING.pollIntervalMs).then(() => {
      controller.abort();
    });

    return queue.consume(
      (claimed) => {
        controller.abort();

        return dispatchWebhookDeliveries(
          dependencies,
          claimed,
        );
      },
      {
        concurrency: 100,
        signal: controller.signal,
        shutdownDeadlineMs: 10_000,
      },
    );
  };
}

/** A delivery's row, as the test checks it. */
interface DeliveryRow {
  readonly id: string;
  readonly webhook_id: string;
  readonly event_id: string;
  readonly status: string;
  readonly attempts: number;
  readonly reason: string | null;
}

/** Every delivery row. */
async function deliveries(): Promise<DeliveryRow[]> {
  const { rows } = await pool.query<DeliveryRow>('SELECT id, webhook_id, event_id, status, attempts, reason FROM webhook_deliveries');

  return rows;
}

/** The `status attempts reason` states of the deliveries of `webhookId`, without repeats. */
function statesOf(
  rows: readonly DeliveryRow[],
  webhookId: string,
): string[] {
  return [
    ...new Set(rows
      .filter((row) => row.webhook_id === webhookId)
      .map((row) => `${row.status} ${String(row.attempts)} ${row.reason ?? '-'}`)),
  ];
}

/** The texts of `keys`, sorted. */
function sorted(keys: readonly string[]): string[] {
  return keys.toSorted((
    left,
    right,
  ) => left.localeCompare(right));
}

/** The Unix seconds of a signature header's `t`. */
function timestampOf(header: string): number {
  return Number(/^t=(\d+)/.exec(header)?.[1]);
}

describe('webhooks end to end, from a submission to the receiver and back through the API', () => {
  it('delivers each status event once to each receiving webhook, settles every delivery, and retries one by hand', async () => {
    const created = await subject.newAccount('Webhooks End To End');
    const authorization = `Bearer ${created.apiKey}`;

    const register = async (letter: string): Promise<Registered> => {
      const response = await subject.client.inject({
        method: 'POST',
        url: '/v1/webhooks',
        headers: { authorization },
        payload: { url: `http://localhost:${String(receiverPort)}/${letter}` },
      });

      expect(response.statusCode).toBe(201);

      return {
        ...response.json<{
          id: string;
          secret: string;
        }>(),
        path: `/${letter}`,
      };
    };

    const webhookA = await register('a');
    const webhookB = await register('b');
    const webhookC = await register('c');
    const webhookD = await register('d');

    const everyWebhook = [
      webhookA,
      webhookB,
      webhookC,
      webhookD,
    ];

    // The webhooks each message names; null when it names none and every webhook of the account receives it.
    const named = new Map<string, readonly Registered[] | null>();

    const submit = async (
      key: string,
      webhooks: readonly Registered[] | null,
    ): Promise<void> => {
      const response = await subject.client.inject({
        method: 'POST',
        url: '/v1/messages',
        headers: {
          authorization,
          'idempotency-key': key,
        },
        payload: {
          channel: 'sms',
          recipient: '+55 11 98765-4321',
          content: { text: `Message ${key}` },
          ...(webhooks === null ? {} : { webhook_ids: webhooks.map((webhook) => webhook.id) }),
        },
      });

      expect(response.statusCode).toBe(201);

      named.set(
        response.json<{ id: string }>().id,
        webhooks,
      );
    };

    await submit(
      'every-webhook',
      null,
    );

    await submit(
      'a-and-c',
      [
        webhookA,
        webhookC,
      ],
    );

    await submit(
      'b-and-d',
      [
        webhookB,
        webhookD,
      ],
    );

    // The events D received before its delete: those of the submissions.
    const { rows: beforeDelete } = await pool.query<{ key: string }>("SELECT message_id || '/' || seq AS key FROM message_events");
    const eventsBeforeDelete = new Set(beforeDelete.map((row) => row.key));

    expect(eventsBeforeDelete.size).toBeGreaterThan(0);

    const deleted = await subject.client.inject({
      method: 'DELETE',
      url: `/v1/webhooks/${webhookD.id}`,
      headers: {
        authorization,
        'if-match': '*',
      },
    });

    expect(deleted.statusCode).toBe(204);

    // The drain: each message is sent through a simulated provider that reports it delivered.
    const timer = new ManualTimer();
    const callbacks: ProviderCallback[] = [];

    const provider = new SimulatedProvider({
      name: SIGNED_PROVIDER,
      channel: 'sms',
      latency: {
        kind: 'fixed',
        ms: 50,
      },
      retryableRate: 0,
      permanentRate: 0,
      rateLimitPerSecond: 1000,
      seed: 1,
      clock,
      timer,
      callback: {
        deliveredRate: 1,
        delayMs: 1000,
      },
      callbackSecret: CALLBACK_SECRET,
      callbackSender: {
        send: async (callback) => {
          callbacks.push(callback);

          return Promise.resolve();
        },
      },
    });

    const setup = {
      pool,
      clock,
      timer,
      providers: [provider],
    };

    const drain = startDrain(
      setup,
      8,
    );

    await untilDrained(setup);

    await stopDrain(
      drain,
      timer,
    );

    await until(
      timer,
      () => Promise.resolve(callbacks.length === named.size),
    );

    expect(drain.incidents).toEqual([]);

    // The callbacks, signed and posted to the API as the provider would.
    const callbackErrors: Error[] = [];

    const callbackSender = new FetchCallbackSender({
      baseUrl,
      signatures: hmacCallbackSignatures,
      clock,
      onError: (error) => callbackErrors.push(error),
    });

    for (const callback of callbacks) {
      await callbackSender.send(callback);
    }

    expect(callbackErrors).toEqual([]);

    const { rows: statuses } = await pool.query<{ status: string }>('SELECT status FROM messages');

    expect(statuses.map((row) => row.status)).toEqual(Array.from(
      { length: named.size },
      () => 'delivered',
    ));

    // Fan-out: one delivery per status event and receiving webhook, none duplicated and none missing.
    const { rows: events } = await pool.query<{
      message_id: string;
      seq: number;
      type: string;
    }>('SELECT message_id, seq, type FROM message_events');

    const expected = events.flatMap((event) => {
      const receivers = (named.get(event.message_id) ?? everyWebhook)
        .filter((webhook) => webhook !== webhookD || eventsBeforeDelete.has(`${event.message_id}/${String(event.seq)}`));

      return receivers.map((webhook) => `${event.message_id} message.${event.type} ${webhook.id}`);
    });

    // Five events each: the message to all four webhooks has 2 × 4 before D's delete and 3 × 3 after,
    // the one to A and C 5 × 2, and the one to B and D 2 × 2 before and 3 × 1 after.
    expect(expected).toHaveLength(34);

    const { rows: written } = await pool.query<{ key: string }>("SELECT message_id || ' ' || event_type || ' ' || webhook_id AS key FROM webhook_deliveries");

    expect(sorted(written.map((row) => row.key))).toEqual(sorted(expected));

    const { rows: duplicated } = await pool.query(
      `SELECT event_id, webhook_id
         FROM webhook_deliveries
        GROUP BY event_id, webhook_id
       HAVING count(*) <> 1`,
    );

    expect(duplicated).toEqual([]);

    const { rows: mixed } = await pool.query(
      `SELECT event_id
         FROM webhook_deliveries
        GROUP BY event_id
       HAVING count(DISTINCT (message_id, event_type)) <> 1`,
    );

    expect(mixed).toEqual([]);

    // The dispatcher: a first round, then a second past B's backoff of half a second.
    const round = dispatcher();
    const bCount = expected.filter((key) => key.endsWith(webhookB.id)).length;

    expect(await round()).toMatchObject({ retried: bCount });

    clock.advance(1000);

    expect(await round()).toMatchObject({ acked: bCount });

    // Past the 24-hour window, a final round finds nothing left to claim.
    clock.advance(WEBHOOK_DELIVERY_DEADLINE_MS + 1000);

    expect(await round()).toEqual({
      acked: 0,
      retried: 0,
      released: 0,
      lostLeases: 0,
    });

    const settled = await deliveries();

    expect(settled.filter((row) => row.status === 'pending')).toEqual([]);

    expect(statesOf(
      settled,
      webhookA.id,
    )).toEqual(['delivered 1 -']);

    expect(statesOf(
      settled,
      webhookB.id,
    )).toEqual(['delivered 2 -']);

    expect(statesOf(
      settled,
      webhookC.id,
    )).toEqual(['failed 1 http_400']);

    expect(statesOf(
      settled,
      webhookD.id,
    )).toEqual(['cancelled 0 webhook_deleted']);

    const { rows: [attemptsOfB] } = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM webhook_delivery_attempts
         JOIN webhook_deliveries ON webhook_deliveries.id = webhook_delivery_attempts.delivery_id
        WHERE webhook_deliveries.webhook_id = $1`,
      [webhookB.id],
    );

    expect(attemptsOfB?.count).toBe(2 * bCount);
    expect(received.filter((request) => request.path === webhookD.path)).toEqual([]);

    // Every delivered body reached its receiver once and verifies with its webhook's secret.
    const answered = received.filter((request) => request.status === 200);

    expect(sorted(answered.map((request) => `${request.path} ${String(request.headers['x-webhook-id'])}`))).toEqual(sorted(settled
      .filter((row) => row.status === 'delivered')
      .map((row) => `${everyWebhook.find((webhook) => webhook.id === row.webhook_id)?.path ?? ''} ${row.event_id}`)));

    const verifies = (request: Received): boolean => {
      const header = String(request.headers['x-webhook-signature']);

      return verify(
        everyWebhook.find((webhook) => webhook.path === request.path)?.secret ?? '',
        request.body,
        header,
        { nowSeconds: timestampOf(header) },
      );
    };

    expect(answered.length).toBeGreaterThan(0);
    expect(answered.filter((request) => !verifies(request))).toEqual([]);

    // The manual attempt: C now answers 2xx, and one of its failed deliveries is posted once more.
    statusOfC = 200;

    const retried = settled.find((row) => row.webhook_id === webhookC.id);

    expect(retried).toBeDefined();

    const deliveryUrl = `/v1/webhooks/${webhookC.id}/deliveries/${retried?.id ?? ''}`;

    const attempted = await subject.client.inject({
      method: 'POST',
      url: `${deliveryUrl}/attempts`,
      headers: { authorization },
    });

    expect(attempted.statusCode).toBe(202);
    expect(attempted.json()).toMatchObject({ status: 'pending' });

    expect(await round()).toMatchObject({ acked: 1 });

    expect((await deliveries()).find((row) => row.id === retried?.id)).toMatchObject({
      status: 'delivered',
      attempts: 2,
      reason: null,
    });

    const { rows: attemptRows } = await pool.query<{
      attempt: number;
      status_code: number | null;
    }>(
      'SELECT attempt, status_code FROM webhook_delivery_attempts WHERE delivery_id = $1 ORDER BY attempt',
      [retried?.id],
    );

    expect(attemptRows).toEqual([
      {
        attempt: 1,
        status_code: 400,
      },
      {
        attempt: 2,
        status_code: 200,
      },
    ]);

    const lastRequest = received.at(-1);

    expect(lastRequest).toMatchObject({
      path: webhookC.path,
      status: 200,
    });

    expect(lastRequest === undefined ? false : verifies(lastRequest)).toBe(true);

    const read = await subject.client.inject({
      method: 'GET',
      url: deliveryUrl,
      headers: { authorization },
    });

    expect(read.statusCode).toBe(200);

    const history = read.json<{ attempt_history: { status_code: number | null }[] }>().attempt_history;

    expect(history.map((attempt) => attempt.status_code)).toEqual([
      400,
      200,
    ]);
  });
});
