import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { WebhookDeliveryVerdict } from '../../src/application/ports.js';
import { createPool } from '../../src/infrastructure/database.js';
import { migrate } from '../../src/infrastructure/migrate.js';
import { PostgresWebhookDeliveryQueue } from '../../src/infrastructure/postgres-webhook-delivery-queue.js';
import { PostgresWebhookRepository } from '../../src/infrastructure/postgres-webhook-repository.js';
import { QUEUE_TIMING } from '../contract/message-queue.contract.js';
import type { WebhookDeliveryQueueFixture } from '../contract/webhook-delivery-queue.contract.js';
import { deliveredPayload, webhookDeliveryQueueContract } from '../contract/webhook-delivery-queue.contract.js';
import { FakeClock, ManualTimer } from '../support/fakes.js';
import { createScratchDatabase, testPool } from './helpers.js';

// Each case runs on a database of its own, so the consumers see only the rows the case added, and
// on a pool large enough that four consumers claim and settle at the same time.
const POOL_SIZE = 10;

const ACCOUNT_ID = 'acct-webhook-queue';
const WEBHOOK_ID = 'wh-queue';

const admin = testPool();

afterAll(async () => {
  await admin.end();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Runs `check` on a migrated database of its own, dropped afterwards. */
async function withDatabase(check: (pool: pg.Pool) => Promise<void>): Promise<void> {
  const scratch = await createScratchDatabase(admin);

  const pool = createPool(
    scratch.url,
    POOL_SIZE,
  );

  try {
    await migrate(pool);
    await check(pool);
  } finally {
    await pool.end();
    await scratch.drop();
  }
}

/** Adds `count` pending deliveries of {@link WEBHOOK_ID}, due a millisecond apart up to `now`; gives their ids, earliest first. */
async function addDue(
  pool: pg.Pool,
  now: Date,
  count: number,
): Promise<string[]> {
  const ids: string[] = [];

  for (let step = 1; step <= count; step += 1) {
    const id = `whd-${randomUUID()}`;
    const eventId = `evt-${randomUUID()}`;
    const messageId = `msg-${randomUUID()}`;

    ids.push(id);

    await pool.query(
      `INSERT INTO webhook_deliveries (id, account_id, webhook_id, event_id, event_type, message_id,
                                       message_created_at, payload, available_at, created_at)
       VALUES ($1, $2, $3, $4, 'message.delivered', $5, $6, $7, $8, $6)`,
      [
        id,
        ACCOUNT_ID,
        WEBHOOK_ID,
        eventId,
        messageId,
        now,
        deliveredPayload(
          eventId,
          messageId,
        ),
        new Date(now.getTime() - (count - step)),
      ],
    );
  }

  return ids;
}

/** Adds one pending delivery of {@link WEBHOOK_ID} due at `now`, with its own attempt limit and deadline; gives its id. */
async function addRenewed(
  pool: pg.Pool,
  now: Date,
  renewal: {
    attemptLimit: number;
    deadlineAt: Date;
  },
): Promise<string> {
  const id = `whd-${randomUUID()}`;
  const eventId = `evt-${randomUUID()}`;
  const messageId = `msg-${randomUUID()}`;

  await pool.query(
    `INSERT INTO webhook_deliveries (id, account_id, webhook_id, event_id, event_type, message_id,
                                     message_created_at, payload, available_at, created_at,
                                     attempt_limit, deadline_at)
     VALUES ($1, $2, $3, $4, 'message.delivered', $5, $6, $7, $6, $6, $8, $9)`,
    [
      id,
      ACCOUNT_ID,
      WEBHOOK_ID,
      eventId,
      messageId,
      now,
      deliveredPayload(
        eventId,
        messageId,
      ),
      renewal.attemptLimit,
      renewal.deadlineAt,
    ],
  );

  return id;
}

/** Creates the account and the webhook of the deliveries on `pool`, and gives the contract's fixture over it. */
async function postgresFixture(pool: pg.Pool): Promise<WebhookDeliveryQueueFixture> {
  await pool.query(
    "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Webhook queue', 1, 1)",
    [ACCOUNT_ID],
  );

  await pool.query(
    "INSERT INTO webhooks (id, account_id, url, secret) VALUES ($1, $2, 'https://example.com/hooks', 'whsec_secret')",
    [
      WEBHOOK_ID,
      ACCOUNT_ID,
    ],
  );

  const clock = new FakeClock(new Date());
  const timer = new ManualTimer();

  return {
    newQueue: () => new PostgresWebhookDeliveryQueue(
      pool,
      {
        ...QUEUE_TIMING,
        clock,
        timer,
      },
    ),
    clock,
    timer,
    addDue: (count) => addDue(
      pool,
      clock.now(),
      count,
    ),
    addRenewed: (renewal) => addRenewed(
      pool,
      clock.now(),
      renewal,
    ),
    deleteWebhook: async () => {
      expect(await new PostgresWebhookRepository(pool).delete({
        accountId: ACCOUNT_ID,
        id: WEBHOOK_ID,
        expectedVersion: 1,
        now: clock.now(),
      })).toBe(true);
    },
    rows: async () => {
      const { rows } = await pool.query<{
        id: string;
        status: 'pending' | 'delivered' | 'failed' | 'cancelled';
        attempts: number;
        available_at: Date;
        last_status_code: number | null;
        reason: string | null;
        is_claimed: boolean;
      }>(`SELECT id, status, attempts, available_at, last_status_code, reason, locked_until IS NOT NULL AS is_claimed
            FROM webhook_deliveries ORDER BY available_at`);

      return rows.map((row) => ({
        id: row.id,
        status: row.status,
        attempts: row.attempts,
        availableAt: row.available_at,
        lastStatusCode: row.last_status_code,
        reason: row.reason,
        isClaimed: row.is_claimed,
      }));
    },
    attempts: async () => {
      const { rows } = await pool.query<{
        delivery_id: string;
        attempt: number;
        at: Date;
        status_code: number | null;
        reason: string | null;
        duration_ms: number;
      }>('SELECT delivery_id, attempt, at, status_code, reason, duration_ms FROM webhook_delivery_attempts ORDER BY delivery_id, attempt');

      return rows.map((row) => ({
        deliveryId: row.delivery_id,
        attempt: row.attempt,
        at: row.at,
        statusCode: row.status_code,
        reason: row.reason,
        durationMs: row.duration_ms,
      }));
    },
  };
}

/** The verdicts a batch of `count` cycles through, so a large batch mixes settles, retries and releases. */
function mixedVerdicts(
  count: number,
  at: Date,
): WebhookDeliveryVerdict[] {
  const attempt = {
    at,
    statusCode: 503,
    reason: 'http_503',
    durationMs: 10,
  };

  const kinds: WebhookDeliveryVerdict[] = [
    {
      kind: 'settle',
      status: 'failed',
      lastStatusCode: 503,
      reason: 'http_503',
      attempt,
    },
    {
      kind: 'retry_later',
      at: new Date(at.getTime() + 60_000),
      lastStatusCode: 503,
      reason: 'http_503',
      attempt,
    },
    { kind: 'release' },
  ];

  return Array.from(
    { length: count },
    (
      _ignored,
      index,
    ) => kinds[index % kinds.length] ?? { kind: 'release' },
  );
}

describe('WebhookDeliveryQueue in PostgreSQL', () => {
  it.each(webhookDeliveryQueueContract)('$name', async ({ check }) => {
    await withDatabase(async (pool) => {
      await check(await postgresFixture(pool));
    });
  });

  it.each([
    3,
    60,
  ])('settles a batch of %i rows in one transaction of two updates and one insert', async (count) => {
    await withDatabase(async (pool) => {
      const fixture = await postgresFixture(pool);

      await fixture.addDue(count);

      const statements: string[] = [];

      const original = Reflect.get(
        pg.Client.prototype,
        'query',
      ) as (...parameters: unknown[]) => unknown;

      // Every statement of the pool goes through a client's query, the claim and the transaction alike.
      vi.spyOn(
        pg.Client.prototype,
        'query',
      ).mockImplementation(function recording(
        this: pg.Client,
        ...parameters: unknown[]
      ) {
        if (typeof parameters[0] === 'string') {
          statements.push(parameters[0]);
        }

        return original.apply(
          this,
          parameters,
        ) as never;
      });

      const summary = await (async () => {
        const controller = new AbortController();

        return fixture.newQueue().consume(
          (deliveries) => {
            controller.abort();

            return Promise.resolve(mixedVerdicts(
              deliveries.length,
              fixture.clock.now(),
            ));
          },
          {
            concurrency: count,
            signal: controller.signal,
            shutdownDeadlineMs: 10_000,
          },
        );
      })();

      vi.restoreAllMocks();

      const verdicts = mixedVerdicts(
        count,
        fixture.clock.now(),
      );

      expect(summary).toEqual({
        acked: verdicts.filter((verdict) => verdict.kind === 'settle').length,
        retried: verdicts.filter((verdict) => verdict.kind === 'retry_later').length,
        released: verdicts.filter((verdict) => verdict.kind === 'release').length,
        lostLeases: 0,
      });

      expect(statements.filter((text) => /^\s*UPDATE webhook_deliveries\b/u.test(text))).toHaveLength(2);
      expect(statements.filter((text) => /^\s*INSERT INTO webhook_delivery_attempts\b/u.test(text))).toHaveLength(1);
      expect(statements.filter((text) => text.startsWith('BEGIN'))).toHaveLength(1);
      expect(statements.filter((text) => text === 'COMMIT')).toHaveLength(1);

      expect(await fixture.attempts()).toHaveLength(verdicts.filter((verdict) => verdict.kind !== 'release').length);
    });
  });
});
