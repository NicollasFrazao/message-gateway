import { randomUUID } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  dispatchWebhookDeliveries,
  WEBHOOK_DELIVERY_SKIPPED_DISABLED,
  type WebhookDispatchDependencies,
} from '../../src/application/dispatch-webhook-deliveries.js';
import type { ConsumeSummary } from '../../src/application/ports.js';
import { createPool } from '../../src/infrastructure/database.js';
import { hmacWebhookSignatures } from '../../src/infrastructure/hmac-webhook-signatures.js';
import { HttpWebhookSender } from '../../src/infrastructure/http-webhook-sender.js';
import { migrate } from '../../src/infrastructure/migrate.js';
import { PostgresWebhookDeliveryQueue } from '../../src/infrastructure/postgres-webhook-delivery-queue.js';
import { PostgresWebhookDispatchReader, PostgresWebhookRepository } from '../../src/infrastructure/postgres-webhook-repository.js';
import { verify } from '../../src/webhook-verify.js';
import { QUEUE_TIMING } from '../contract/message-queue.contract.js';
import { deliveredPayload } from '../contract/webhook-delivery-queue.contract.js';
import { FakeClock, ManualTimer, RecordingMetrics } from '../support/fakes.js';
import { createScratchDatabase, testPool } from './helpers.js';

const POOL_SIZE = 4;
const ACCOUNT_ID = 'acct-webhook-dispatch';
const SECRET = 'whsec_dispatch_current';
const OLD_SECRET = 'whsec_dispatch_previous';

/** A request the receiver got, as it got it. */
interface Received {
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

const admin = testPool();

let server: Server | undefined;

afterAll(async () => {
  await admin.end();
});

afterEach(async () => {
  const open = server;

  server = undefined;

  if (open === undefined) {
    return;
  }

  open.closeAllConnections();

  await new Promise((resolve) => {
    open.close(resolve);
  });
});

/** Starts a receiver on 127.0.0.1 that records each request and answers the next status of `statuses`, 200 once they run out; gives its port. */
async function receiver(
  received: Received[],
  statuses: number[],
): Promise<number> {
  const started = createServer((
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
        received.push({
          headers: request.headers,
          body,
        });

        response.statusCode = statuses.shift() ?? 200;
        response.end();
      },
    );
  });

  server = started;

  await new Promise<void>((resolve) => {
    started.listen(
      0,
      '127.0.0.1',
      resolve,
    );
  });

  return (started.address() as AddressInfo).port;
}

/** Runs `check` on a migrated database of its own, with the account of the deliveries, dropped afterwards. */
async function withDatabase(check: (pool: pg.Pool) => Promise<void>): Promise<void> {
  const scratch = await createScratchDatabase(admin);

  const pool = createPool(
    scratch.url,
    POOL_SIZE,
  );

  try {
    await migrate(pool);

    await pool.query(
      "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Webhook dispatch', 1, 1)",
      [ACCOUNT_ID],
    );

    await check(pool);
  } finally {
    await pool.end();
    await scratch.drop();
  }
}

/** The fields of a webhook the cases set. */
interface WebhookRowInput {
  readonly id: string;
  readonly url: string;
  readonly enabled?: boolean;
  readonly previousSecretExpiresAt?: Date;
}

/** Stores a webhook signed with {@link SECRET}, and {@link OLD_SECRET} until `previousSecretExpiresAt` when given. */
async function addWebhook(
  pool: pg.Pool,
  input: WebhookRowInput,
): Promise<void> {
  await pool.query(
    `INSERT INTO webhooks (id, account_id, url, enabled, secret, previous_secret, previous_secret_expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      input.id,
      ACCOUNT_ID,
      input.url,
      input.enabled ?? true,
      SECRET,
      input.previousSecretExpiresAt === undefined ? null : OLD_SECRET,
      input.previousSecretExpiresAt ?? null,
    ],
  );
}

/** Stores a pending delivery of event `eventId` to `webhookId`, written and due at `now`; gives its id. */
async function addDelivery(
  pool: pg.Pool,
  webhookId: string,
  eventId: string,
  now: Date,
): Promise<string> {
  const id = `whd-${randomUUID()}`;
  const messageId = `msg-${randomUUID()}`;

  await pool.query(
    `INSERT INTO webhook_deliveries (id, account_id, webhook_id, event_id, event_type, message_id,
                                     message_created_at, payload, available_at, created_at)
     VALUES ($1, $2, $3, $4, 'message.delivered', $5, $6, $7, $6, $6)`,
    [
      id,
      ACCOUNT_ID,
      webhookId,
      eventId,
      messageId,
      now,
      deliveredPayload(
        eventId,
        messageId,
      ),
    ],
  );

  return id;
}

/** A delivery's row, as the cases check it. */
interface DeliveryRow {
  readonly id: string;
  readonly status: string;
  readonly attempts: number;
  readonly last_status_code: number | null;
  readonly reason: string | null;
  readonly available_at: Date;
}

/** Every delivery row, by id. */
async function deliveries(pool: pg.Pool): Promise<Map<string, DeliveryRow>> {
  const { rows } = await pool.query<DeliveryRow>('SELECT id, status, attempts, last_status_code, reason, available_at FROM webhook_deliveries');

  return new Map(rows.map((row) => [
    row.id,
    row,
  ]));
}

/** An attempt row, as the cases check it. */
interface AttemptRow {
  readonly delivery_id: string;
  readonly attempt: number;
  readonly status_code: number | null;
  readonly reason: string | null;
}

/** Every attempt row, in delivery and attempt order. */
async function attempts(pool: pg.Pool): Promise<AttemptRow[]> {
  const { rows } = await pool.query<AttemptRow>('SELECT delivery_id, attempt, status_code, reason FROM webhook_delivery_attempts ORDER BY delivery_id, attempt');

  return rows;
}

/** The dispatcher of a case, over the real queue, reader, signatures and sender, on a fake clock. */
interface Dispatcher {
  readonly clock: FakeClock;
  readonly metrics: RecordingMetrics;
  /** Claims the due deliveries once, dispatches them as one batch, and stops once their verdicts are settled. */
  round(): Promise<ConsumeSummary>;
}

/** Builds the dispatcher of a case; `lookup` answers every name the sender resolves. */
function dispatcher(
  pool: pg.Pool,
  lookup: (hostname: string) => Promise<readonly string[]>,
): Dispatcher {
  const clock = new FakeClock(new Date());
  const metrics = new RecordingMetrics();

  const queue = new PostgresWebhookDeliveryQueue(
    pool,
    {
      ...QUEUE_TIMING,
      clock,
      timer: new ManualTimer(),
    },
  );

  const dependencies: WebhookDispatchDependencies = {
    webhooks: new PostgresWebhookDispatchReader(pool),
    sender: new HttpWebhookSender({
      timeoutMs: 5000,
      allowLocalhostLoopback: true,
      lookup,
      clock,
    }),
    signatures: hmacWebhookSignatures,
    clock,
    metrics,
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

  return {
    clock,
    metrics,
    round: () => {
      const controller = new AbortController();

      return queue.consume(
        (claimed) => {
          controller.abort();

          return dispatchWebhookDeliveries(
            dependencies,
            claimed,
          );
        },
        {
          concurrency: 16,
          signal: controller.signal,
          shutdownDeadlineMs: 10_000,
        },
      );
    },
  };
}

/** A lookup that answers 127.0.0.1 for `localhost`, as the system resolver does, and `others` for any other name. */
function lookupWith(others: readonly string[] = []): (hostname: string) => Promise<readonly string[]> {
  return (hostname) => Promise.resolve(hostname === 'localhost' ? ['127.0.0.1'] : others);
}

/** The Unix seconds of a signature header's `t`. */
function timestampOf(header: string): number {
  return Number(/^t=(\d+)/.exec(header)?.[1]);
}

describe('webhook dispatch in PostgreSQL over HTTP', () => {
  it('retries a 503 and delivers on the 200, one attempt row each, signed and identified the same way', async () => {
    await withDatabase(async (pool) => {
      const received: Received[] = [];

      const port = await receiver(
        received,
        [503],
      );

      await addWebhook(
        pool,
        {
          id: 'wh-a',
          url: `http://localhost:${port}/hooks`,
        },
      );

      const run = dispatcher(
        pool,
        lookupWith(),
      );

      const id = await addDelivery(
        pool,
        'wh-a',
        'evt-1',
        run.clock.now(),
      );

      expect(await run.round()).toMatchObject({ retried: 1 });

      const retried = (await deliveries(pool)).get(id);

      expect(retried).toMatchObject({
        status: 'pending',
        attempts: 1,
        last_status_code: 503,
        reason: 'http_503',
      });

      // Attempt 1 with a random of one half: half of the 1000 ms base.
      expect(retried?.available_at).toEqual(new Date(run.clock.now().getTime() + 500));

      run.clock.advance(1000);

      expect(await run.round()).toMatchObject({ acked: 1 });

      expect((await deliveries(pool)).get(id)).toMatchObject({
        status: 'delivered',
        attempts: 2,
        last_status_code: 200,
        reason: null,
      });

      expect(await attempts(pool)).toEqual([
        {
          delivery_id: id,
          attempt: 1,
          status_code: 503,
          reason: 'http_503',
        },
        {
          delivery_id: id,
          attempt: 2,
          status_code: 200,
          reason: null,
        },
      ]);

      expect(received.map((request) => [
        request.headers['content-type'],
        request.headers['x-webhook-id'],
        request.headers['x-webhook-event'],
        request.headers['x-webhook-attempt'],
      ])).toEqual([
        [
          'application/json',
          'evt-1',
          'message.delivered',
          '1',
        ],
        [
          'application/json',
          'evt-1',
          'message.delivered',
          '2',
        ],
      ]);

      for (const request of received) {
        const header = String(request.headers['x-webhook-signature']);

        expect(JSON.parse(request.body)).toEqual(deliveredPayload(
          'evt-1',
          expect.any(String) as string,
        ));

        expect(header.match(/v1=/g)).toHaveLength(1);

        expect(verify(
          SECRET,
          request.body,
          header,
          { nowSeconds: timestampOf(header) },
        )).toBe(true);
      }
    });
  });

  it('gives up a 400 at once as failed, with one attempt row', async () => {
    await withDatabase(async (pool) => {
      const received: Received[] = [];

      const port = await receiver(
        received,
        [400],
      );

      await addWebhook(
        pool,
        {
          id: 'wh-a',
          url: `http://localhost:${port}/hooks`,
        },
      );

      const run = dispatcher(
        pool,
        lookupWith(),
      );

      const id = await addDelivery(
        pool,
        'wh-a',
        'evt-1',
        run.clock.now(),
      );

      expect(await run.round()).toMatchObject({ acked: 1 });

      expect((await deliveries(pool)).get(id)).toMatchObject({
        status: 'failed',
        attempts: 1,
        last_status_code: 400,
        reason: 'http_400',
      });

      expect(await attempts(pool)).toEqual([
        {
          delivery_id: id,
          attempt: 1,
          status_code: 400,
          reason: 'http_400',
        },
      ]);
    });
  });

  it('sends one event to two webhooks with the same X-Webhook-Id, signed with both secrets during a rotation', async () => {
    await withDatabase(async (pool) => {
      const received: Received[] = [];

      const port = await receiver(
        received,
        [],
      );

      const run = dispatcher(
        pool,
        lookupWith(),
      );

      await addWebhook(
        pool,
        {
          id: 'wh-a',
          url: `http://localhost:${port}/a`,
          previousSecretExpiresAt: new Date(run.clock.now().getTime() + 3_600_000),
        },
      );

      await addWebhook(
        pool,
        {
          id: 'wh-b',
          url: `http://localhost:${port}/b`,
        },
      );

      for (const webhookId of [
        'wh-a',
        'wh-b',
      ]) {
        await addDelivery(
          pool,
          webhookId,
          'evt-shared',
          run.clock.now(),
        );
      }

      expect(await run.round()).toMatchObject({ acked: 2 });

      expect(received.map((request) => request.headers['x-webhook-id'])).toEqual([
        'evt-shared',
        'evt-shared',
      ]);

      const rotating = received.find((request) => String(request.headers['x-webhook-signature']).split(',').length === 3);

      expect(rotating).toBeDefined();

      const header = String(rotating?.headers['x-webhook-signature']);

      for (const secret of [
        SECRET,
        OLD_SECRET,
      ]) {
        expect(verify(
          secret,
          rotating?.body ?? '',
          header,
          { nowSeconds: timestampOf(header) },
        )).toBe(true);
      }
    });
  });

  it('fails as blocked_address, without connecting, a host whose DNS now points at a private or loopback address', async () => {
    await withDatabase(async (pool) => {
      const received: Received[] = [];

      const port = await receiver(
        received,
        [],
      );

      await addWebhook(
        pool,
        {
          id: 'wh-private',
          url: `http://hooks.example.com:${port}/hooks`,
        },
      );

      await addWebhook(
        pool,
        {
          id: 'wh-loopback',
          url: `http://rebound.example.com:${port}/hooks`,
        },
      );

      // The names resolved to a public address when the webhooks were saved; they now resolve inside.
      const run = dispatcher(
        pool,
        (hostname) => Promise.resolve(hostname === 'hooks.example.com' ? ['10.0.0.8'] : ['127.0.0.1']),
      );

      const privateId = await addDelivery(
        pool,
        'wh-private',
        'evt-1',
        run.clock.now(),
      );

      const loopbackId = await addDelivery(
        pool,
        'wh-loopback',
        'evt-1',
        run.clock.now(),
      );

      expect(await run.round()).toMatchObject({ acked: 2 });

      const rows = await deliveries(pool);

      for (const id of [
        privateId,
        loopbackId,
      ]) {
        expect(rows.get(id)).toMatchObject({
          status: 'failed',
          attempts: 1,
          last_status_code: null,
          reason: 'blocked_address',
        });
      }

      expect((await attempts(pool)).map((row) => row.reason)).toEqual([
        'blocked_address',
        'blocked_address',
      ]);

      expect(received).toEqual([]);
    });
  });

  it('cancels a deleted webhook\'s delivery and skips a disabled one\'s, with no attempt and nothing sent', async () => {
    await withDatabase(async (pool) => {
      const received: Received[] = [];

      const port = await receiver(
        received,
        [],
      );

      await addWebhook(
        pool,
        {
          id: 'wh-deleted',
          url: `http://localhost:${port}/deleted`,
        },
      );

      await addWebhook(
        pool,
        {
          id: 'wh-disabled',
          url: `http://localhost:${port}/disabled`,
          enabled: false,
        },
      );

      const run = dispatcher(
        pool,
        lookupWith(),
      );

      const deletedId = await addDelivery(
        pool,
        'wh-deleted',
        'evt-1',
        run.clock.now(),
      );

      const disabledId = await addDelivery(
        pool,
        'wh-disabled',
        'evt-1',
        run.clock.now(),
      );

      // Soft-deleted without the repository's cancel, as if the delete landed after the claim's read.
      await pool.query(
        "UPDATE webhooks SET deleted_at = now(), version = version + 1 WHERE id = 'wh-deleted'",
      );

      expect(await run.round()).toMatchObject({
        acked: 1,
        released: 1,
      });

      const rows = await deliveries(pool);

      expect(rows.get(deletedId)).toMatchObject({
        status: 'cancelled',
        attempts: 0,
        reason: 'webhook_deleted',
      });

      expect(rows.get(disabledId)).toMatchObject({
        status: 'pending',
        attempts: 0,
      });

      expect(rows.get(disabledId)?.available_at).toEqual(new Date(run.clock.now().getTime() + 60_000));
      expect(run.metrics.count(WEBHOOK_DELIVERY_SKIPPED_DISABLED)).toBe(1);
      expect(await attempts(pool)).toEqual([]);
      expect(received).toEqual([]);
    });
  });
});

describe('PostgresWebhookDispatchReader', () => {
  it('reads live and deleted webhooks across accounts in one statement, and nothing for no id', async () => {
    await withDatabase(async (pool) => {
      await addWebhook(
        pool,
        {
          id: 'wh-live',
          url: 'https://live.example.com/hooks',
        },
      );

      await addWebhook(
        pool,
        {
          id: 'wh-gone',
          url: 'https://gone.example.com/hooks',
        },
      );

      expect(await new PostgresWebhookRepository(pool).delete({
        accountId: ACCOUNT_ID,
        id: 'wh-gone',
        expectedVersion: 1,
        now: new Date(),
      })).toBe(true);

      const reader = new PostgresWebhookDispatchReader(pool);

      const targets = await reader.findManyIncludingDeleted([
        'wh-live',
        'wh-gone',
        'wh-unknown',
      ]);

      expect(targets.map((target) => [
        target.webhook.id,
        target.webhook.url,
        target.deleted,
      ]).toSorted((
        left,
        right,
      ) => String(left[0]).localeCompare(String(right[0])))).toEqual([
        [
          'wh-gone',
          'https://gone.example.com/hooks',
          true,
        ],
        [
          'wh-live',
          'https://live.example.com/hooks',
          false,
        ],
      ]);

      expect(await reader.findManyIncludingDeleted([])).toEqual([]);
    });
  });
});
