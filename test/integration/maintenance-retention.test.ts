import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import type { MaintenanceReport } from '../../src/application/maintenance.js';
import { monthsFrom, runMaintenance } from '../../src/application/maintenance.js';
import { migrate } from '../../src/infrastructure/migrate.js';
import { PostgresDatabaseMaintenance } from '../../src/infrastructure/postgres-database-maintenance.js';
import { FakeClock, ManualTimer } from '../support/fakes.js';
import { ScriptedProvider } from '../support/scripted-provider.js';
import { startDrain, stopDrain, untilDrained } from './delivery-fixture.js';
import { testPool, withScratchDatabase } from './helpers.js';

const pool = testPool();

afterAll(async () => {
  await pool.end();
});

const NOW = new Date();

/** The UTC month `offset` months after the current one, as `YYYY-MM`. */
function month(offset: number): string {
  return monthsFrom(
    new Date(Date.UTC(
      NOW.getUTCFullYear(),
      NOW.getUTCMonth() + offset,
      1,
    )),
    1,
  )[0] ?? '';
}

/** The middle of the UTC month `offset` months after the current one. */
function midMonth(offset: number): Date {
  return new Date(`${month(offset)}-15T12:00:00Z`);
}

/** `YYYY-MM` as the suffix of a partition name, `YYYY_MM`. */
function suffix(value: string): string {
  return value.replace(
    '-',
    '_',
  );
}

/** Orders names as text, whatever the database's collation. */
function byName(
  left: string,
  right: string,
): number {
  return left.localeCompare(right);
}

/** Inserts an account with raw SQL and gives its id. */
async function insertAccount(db: pg.Pool): Promise<string> {
  const id = `acct-${randomUUID()}`;

  await db.query(
    "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Retention Ltd', 1, 1)",
    [id],
  );

  return id;
}

/** Inserts a queued SMS created at `createdAt`, with its `accepted` event, and gives its id. */
async function insertMessage(
  db: pg.Pool,
  accountId: string,
  createdAt: Date,
): Promise<string> {
  const id = `msg-${randomUUID()}`;

  await db.query(
    `INSERT INTO messages (id, account_id, channel, recipient, content, status, created_at)
     VALUES ($1, $2, 'sms', '+5511987654321', '{"text":"Hi"}', 'queued', $3)`,
    [
      id,
      accountId,
      createdAt,
    ],
  );

  await db.query(
    `INSERT INTO message_events (message_id, message_created_at, seq, type, at)
     VALUES ($1, $2, 1, 'accepted', $2)`,
    [
      id,
      createdAt,
    ],
  );

  return id;
}

/** The partitions of `table`, by name. */
async function partitionsOf(
  db: pg.Pool,
  table: string,
): Promise<string[]> {
  const { rows } = await db.query<{ name: string }>(
    `SELECT child.relname AS name
       FROM pg_inherits
       JOIN pg_class child ON child.oid = pg_inherits.inhrelid
      WHERE pg_inherits.inhparent = $1::regclass
      ORDER BY 1`,
    [table],
  );

  return rows.map((row) => row.name);
}

/** How many rows of `table` have `column` equal to `value`. */
async function countWhere(
  db: pg.Pool,
  table: string,
  column: string,
  value: string,
): Promise<number> {
  const { rows: [row] } = await db.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM ${table} WHERE ${column} = $1`,
    [value],
  );

  return row?.count ?? 0;
}

/** A migrated scratch database with the partitions of the eight months before the current one. */
async function withHistory(work: (scratch: pg.Pool) => Promise<void>): Promise<void> {
  await withScratchDatabase(
    pool,
    async (scratch) => {
      await migrate(scratch);

      await new PostgresDatabaseMaintenance(scratch).ensureMonthlyPartitions(monthsFrom(
        new Date(`${month(-8)}-01T00:00:00Z`),
        8,
      ));

      await work(scratch);
    },
  );
}

/** Runs maintenance on `scratch` at the current time and fails the test unless it ran. */
async function maintain(
  scratch: pg.Pool,
  retentionMonths = 6,
): Promise<MaintenanceReport> {
  const outcome = await runMaintenance({
    maintenance: new PostgresDatabaseMaintenance(scratch),
    clock: new FakeClock(NOW),
    retentionMonths,
  });

  if (outcome.status !== 'ran') {
    throw new Error('maintenance did not run');
  }

  return outcome;
}

describe('retention by dropping monthly partitions', () => {
  it('drops the months before the six most recent, and keeps those, the months ahead and the default partitions', async () => {
    await withHistory(async (scratch) => {
      const accountId = await insertAccount(scratch);

      const old = await insertMessage(
        scratch,
        accountId,
        midMonth(-7),
      );

      const kept = await insertMessage(
        scratch,
        accountId,
        midMonth(-5),
      );

      // A month with no partition: the row sits in the default partitions.
      const stray = await insertMessage(
        scratch,
        accountId,
        midMonth(-20),
      );

      const report = await maintain(scratch);

      expect(report.retention).toEqual([
        -8,
        -7,
        -6,
      ].flatMap((offset) => [
        {
          table: 'message_events',
          month: month(offset),
          status: 'dropped',
        },
        {
          table: 'messages',
          month: month(offset),
          status: 'dropped',
        },
      ]));

      expect(report.kept).toEqual([]);

      for (const table of [
        'messages',
        'message_events',
      ]) {
        expect((await partitionsOf(
          scratch,
          table,
        )).toSorted(byName)).toEqual([
          ...monthsFrom(
            new Date(`${month(-5)}-01T00:00:00Z`),
            9,
          ).map((retained) => `${table}_${suffix(retained)}`),
          `${table}_default`,
        ].toSorted(byName));
      }

      expect(await countWhere(
        scratch,
        'messages',
        'id',
        old,
      )).toBe(0);

      expect(await countWhere(
        scratch,
        'message_events',
        'message_id',
        kept,
      )).toBe(1);

      expect(await countWhere(
        scratch,
        'messages_default',
        'id',
        stray,
      )).toBe(1);

      // Nothing is left to drop on the next run.
      expect((await maintain(scratch)).retention).toEqual([]);
    });
  });

  it('keeps an opt-out older than the retention', async () => {
    await withHistory(async (scratch) => {
      const accountId = await insertAccount(scratch);
      const optOutId = `opt-${randomUUID()}`;

      await scratch.query(
        `INSERT INTO opt_outs (id, account_id, channel, recipient, created_at)
         VALUES ($1, $2, 'sms', '+5511987654321', $3)`,
        [
          optOutId,
          accountId,
          midMonth(-24),
        ],
      );

      await maintain(scratch);

      expect(await countWhere(
        scratch,
        'opt_outs',
        'id',
        optOutId,
      )).toBe(1);
    });
  });

  it('skips and reports a month with a pending outbox row, and drops the others', async () => {
    await withHistory(async (scratch) => {
      const accountId = await insertAccount(scratch);
      const createdAt = midMonth(-7);

      const pending = await insertMessage(
        scratch,
        accountId,
        createdAt,
      );

      await scratch.query(
        `INSERT INTO outbox (message_id, message_created_at, partition_key, available_at)
         VALUES ($1, $2, $3, $2)`,
        [
          pending,
          createdAt,
          accountId,
        ],
      );

      const report = await maintain(scratch);

      expect(report.kept).toEqual([
        {
          table: 'message_events',
          month: month(-7),
          status: 'referenced',
        },
        {
          table: 'messages',
          month: month(-7),
          status: 'referenced',
        },
      ]);

      expect(report.retention.filter((outcome) => outcome.status === 'dropped')).toHaveLength(4);

      expect(await partitionsOf(
        scratch,
        'message_events',
      )).toContain(`message_events_${suffix(month(-7))}`);

      expect(await countWhere(
        scratch,
        'message_events',
        'message_id',
        pending,
      )).toBe(1);

      expect(await partitionsOf(
        scratch,
        'messages',
      )).not.toContain(`messages_${suffix(month(-8))}`);
    });
  });

  it('drops a month once the drain has delivered its messages and removed their outbox rows', async () => {
    await withHistory(async (scratch) => {
      const accountId = await insertAccount(scratch);
      const createdAt = midMonth(-7);

      const pending = await insertMessage(
        scratch,
        accountId,
        createdAt,
      );

      await scratch.query(
        `INSERT INTO outbox (message_id, message_created_at, partition_key, available_at)
         VALUES ($1, $2, $3, $2)`,
        [
          pending,
          createdAt,
          accountId,
        ],
      );

      expect((await maintain(scratch)).kept.map((outcome) => outcome.status)).toEqual([
        'referenced',
        'referenced',
      ]);

      const setup = {
        pool: scratch,
        clock: new FakeClock(NOW),
        timer: new ManualTimer(),
        providers: [
          new ScriptedProvider(
            'sms_primary',
            'sms',
          ),
        ],
        // Long enough that a message months old is still sent rather than expired.
        messageTtlSeconds: 1_000_000_000,
      };

      const drain = startDrain(
        setup,
        1,
      );

      await untilDrained(setup);

      await stopDrain(
        drain,
        setup.timer,
      );

      expect(setup.providers[0]?.sends).toEqual([`${pending}:1`]);

      const report = await maintain(scratch);

      expect(report.kept).toEqual([]);

      expect(report.retention).toEqual([
        {
          table: 'message_events',
          month: month(-7),
          status: 'dropped',
        },
        {
          table: 'messages',
          month: month(-7),
          status: 'dropped',
        },
      ]);

      expect(await countWhere(
        scratch,
        'messages',
        'id',
        pending,
      )).toBe(0);
    });
  });

  it('keeps a messages partition whose rows are still referenced from a default partition', async () => {
    await withScratchDatabase(
      pool,
      async (scratch) => {
        await migrate(scratch);

        // Only messages gets the month: its events go to message_events_default.
        await scratch.query(
          "SELECT ensure_monthly_partition('messages', $1::date)",
          [`${month(-10)}-01`],
        );

        const messageId = await insertMessage(
          scratch,
          await insertAccount(scratch),
          midMonth(-10),
        );

        expect(await new PostgresDatabaseMaintenance(scratch).dropMonthlyPartitionsBefore(month(-5))).toEqual([
          {
            table: 'messages',
            month: month(-10),
            status: 'referenced',
          },
        ]);

        expect(await countWhere(
          scratch,
          'messages',
          'id',
          messageId,
        )).toBe(1);
      },
    );
  });

  it('keeps a month whose table lock is not granted in time', async () => {
    await withHistory(async (scratch) => {
      const holder = await scratch.connect();

      try {
        await holder.query('BEGIN');
        await holder.query('LOCK TABLE message_events IN ACCESS SHARE MODE');

        const maintenance = new PostgresDatabaseMaintenance(
          scratch,
          { partitionDropLockTimeoutMs: 50 },
        );

        const outcomes = await maintenance.dropMonthlyPartitionsBefore(month(-7));

        expect(outcomes).toEqual([
          {
            table: 'message_events',
            month: month(-8),
            status: 'locked',
          },
          {
            table: 'messages',
            month: month(-8),
            status: 'locked',
          },
        ]);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }

      expect(await partitionsOf(
        scratch,
        'messages',
      )).toContain(`messages_${suffix(month(-8))}`);
    });
  });
});

describe('idempotency key expiry', () => {
  it('deletes the keys older than 24 hours in batches of the configured size, and keeps the newer ones', async () => {
    await withScratchDatabase(
      pool,
      async (scratch) => {
        await migrate(scratch);

        const accountId = await insertAccount(scratch);
        const hour = 60 * 60 * 1000;

        const ages = [
          25,
          26,
          48,
          100,
          1000,
          23,
          1,
        ];

        for (const [
          index,
          age,
        ] of ages.entries()) {
          await scratch.query(
            `INSERT INTO idempotency_keys (account_id, key, fingerprint, response_status, response_headers, response_body, created_at)
             VALUES ($1, $2, 'fingerprint', 201, '{}', '{}', $3)`,
            [
              accountId,
              `key-${String(index)}-${String(age)}h`,
              new Date(NOW.getTime() - (age * hour)),
            ],
          );
        }

        const outcome = await runMaintenance({
          maintenance: new PostgresDatabaseMaintenance(
            scratch,
            { idempotencyExpiryBatchSize: 2 },
          ),
          clock: new FakeClock(NOW),
          retentionMonths: 6,
        });

        expect(outcome).toMatchObject({
          status: 'ran',
          idempotencyKeys: {
            deleted: 5,
            batches: 3,
          },
        });

        const { rows } = await scratch.query<{ key: string }>('SELECT key FROM idempotency_keys ORDER BY key');

        expect(rows.map((row) => row.key)).toEqual([
          'key-5-23h',
          'key-6-1h',
        ]);
      },
    );
  });

  it.each([
    0,
    1.5,
  ])('refuses a batch size of %s', (size) => {
    expect(() => new PostgresDatabaseMaintenance(
      pool,
      { idempotencyExpiryBatchSize: size },
    )).toThrow(RangeError);
  });
});

/** Inserts a webhook of `accountId` with raw SQL and gives its id. */
async function insertWebhook(
  db: pg.Pool,
  accountId: string,
): Promise<string> {
  const id = `wh-${randomUUID()}`;

  await db.query(
    "INSERT INTO webhooks (id, account_id, url, secret) VALUES ($1, $2, 'https://example.com/hooks', 'whsec_secret')",
    [
      id,
      accountId,
    ],
  );

  return id;
}

/** A webhook delivery to seed: its id, status and how many days ago it was last updated. */
interface SeededDelivery {
  readonly id: string;
  readonly status: 'pending' | 'delivered' | 'failed' | 'cancelled';
  readonly ageDays: number;
}

/** Inserts `delivery` for `webhookId` with raw SQL, created and last updated `ageDays` ago, with one attempt row. */
async function insertDelivery(
  db: pg.Pool,
  webhookId: string,
  delivery: SeededDelivery,
): Promise<void> {
  const at = new Date(NOW.getTime() - (delivery.ageDays * 24 * 60 * 60 * 1000));

  await db.query(
    `INSERT INTO webhook_deliveries (id, account_id, webhook_id, event_id, event_type, message_id,
                                     message_created_at, payload, attempts, available_at, status,
                                     created_at, updated_at)
     VALUES ($1, 'acct', $2, $3, 'message.delivered', $4, $5, '{"id":"evt"}', 1, $5, $6, $5, $5)`,
    [
      delivery.id,
      webhookId,
      `evt-${delivery.id}`,
      `msg-${delivery.id}`,
      at,
      delivery.status,
    ],
  );

  await db.query(
    `INSERT INTO webhook_delivery_attempts (delivery_id, attempt, at, status_code, duration_ms)
     VALUES ($1, 1, $2, 200, 12)`,
    [
      delivery.id,
      at,
    ],
  );
}

describe('delivered webhook delivery cleanup', () => {
  it('deletes the deliveries delivered more than 30 days ago with their attempts, in batches, and keeps every other', async () => {
    await withScratchDatabase(
      pool,
      async (scratch) => {
        await migrate(scratch);

        const webhookId = await insertWebhook(
          scratch,
          await insertAccount(scratch),
        );

        const deliveries: SeededDelivery[] = [
          {
            id: 'delivered-31d',
            status: 'delivered',
            ageDays: 31,
          },
          {
            id: 'delivered-45d',
            status: 'delivered',
            ageDays: 45,
          },
          {
            id: 'delivered-400d',
            status: 'delivered',
            ageDays: 400,
          },
          {
            id: 'delivered-29d',
            status: 'delivered',
            ageDays: 29,
          },
          {
            id: 'delivered-1d',
            status: 'delivered',
            ageDays: 1,
          },
          {
            id: 'pending-90d',
            status: 'pending',
            ageDays: 90,
          },
          {
            id: 'failed-90d',
            status: 'failed',
            ageDays: 90,
          },
          {
            id: 'cancelled-90d',
            status: 'cancelled',
            ageDays: 90,
          },
          {
            id: 'failed-1d',
            status: 'failed',
            ageDays: 1,
          },
        ];

        for (const delivery of deliveries) {
          await insertDelivery(
            scratch,
            webhookId,
            delivery,
          );
        }

        const outcome = await runMaintenance({
          maintenance: new PostgresDatabaseMaintenance(
            scratch,
            { webhookDeliveryCleanupBatchSize: 2 },
          ),
          clock: new FakeClock(NOW),
          retentionMonths: 6,
        });

        expect(outcome).toMatchObject({
          status: 'ran',
          webhookDeliveries: {
            deleted: 3,
            batches: 2,
          },
        });

        const kept = [
          'cancelled-90d',
          'delivered-1d',
          'delivered-29d',
          'failed-1d',
          'failed-90d',
          'pending-90d',
        ];

        const { rows: remaining } = await scratch.query<{ id: string }>('SELECT id FROM webhook_deliveries ORDER BY id');

        expect(remaining.map((row) => row.id)).toEqual(kept);

        const { rows: attempts } = await scratch.query<{ deliveryId: string }>('SELECT delivery_id AS "deliveryId" FROM webhook_delivery_attempts ORDER BY delivery_id');

        expect(attempts.map((row) => row.deliveryId)).toEqual(kept);

        const { rows: webhooks } = await scratch.query<{ id: string }>('SELECT id FROM webhooks');

        expect(webhooks.map((row) => row.id)).toEqual([webhookId]);
      },
    );
  });

  it.each([
    0,
    1.5,
  ])('refuses a batch size of %s', (size) => {
    expect(() => new PostgresDatabaseMaintenance(
      pool,
      { webhookDeliveryCleanupBatchSize: size },
    )).toThrow(RangeError);
  });
});

describe('one maintenance run at a time', () => {
  it('skips a run while another instance holds the lock, and runs once it is released', async () => {
    await withScratchDatabase(
      pool,
      async (scratch) => {
        await migrate(scratch);

        const first = new PostgresDatabaseMaintenance(scratch);
        let release = (): void => undefined;

        const released = new Promise<void>((resolve) => {
          release = resolve;
        });

        let signalStarted = (): void => undefined;

        const started = new Promise<void>((resolve) => {
          signalStarted = resolve;
        });

        const holding = first.runExclusively(async () => {
          signalStarted();
          await released;

          return 'first';
        });

        await started;

        const second = await runMaintenance({
          maintenance: new PostgresDatabaseMaintenance(scratch),
          clock: new FakeClock(NOW),
          retentionMonths: 6,
        });

        expect(second).toEqual({ status: 'busy' });

        release();

        expect(await holding).toBe('first');

        const third = await runMaintenance({
          maintenance: new PostgresDatabaseMaintenance(scratch),
          clock: new FakeClock(NOW),
          retentionMonths: 6,
        });

        expect(third.status).toBe('ran');
      },
    );
  });

  it('lets exactly one of two concurrent runs through', async () => {
    await withScratchDatabase(
      pool,
      async (scratch) => {
        await migrate(scratch);

        const maintenance = new PostgresDatabaseMaintenance(scratch);
        let release = (): void => undefined;

        const released = new Promise<void>((resolve) => {
          release = resolve;
        });

        const runs = [
          maintenance.runExclusively(async () => {
            await released;

            return 'ran';
          }),
          maintenance.runExclusively(async () => {
            await released;

            return 'ran';
          }),
        ];

        // Whichever takes the lock second answers at once; the other waits for the release.
        const skipped = await Promise.race(runs);

        release();

        expect(skipped).toBeUndefined();

        expect(await Promise.all(runs)).toContain('ran');
      },
    );
  });

  it('releases the lock and rethrows when the work fails', async () => {
    await withScratchDatabase(
      pool,
      async (scratch) => {
        await migrate(scratch);

        const maintenance = new PostgresDatabaseMaintenance(scratch);

        await expect(maintenance.runExclusively(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');

        expect(await maintenance.runExclusively(() => Promise.resolve('ran'))).toBe('ran');
      },
    );
  });
});
