import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { monthsFrom, runMaintenance } from '../../src/application/maintenance.js';
import { migrate } from '../../src/infrastructure/migrate.js';
import { PostgresDatabaseMaintenance } from '../../src/infrastructure/postgres-database-maintenance.js';
import { FakeClock } from '../support/fakes.js';
import { testPool, withScratchDatabase } from './helpers.js';

const pool = testPool();

afterAll(async () => {
  await pool.end();
});

const MIGRATIONS = fileURLToPath(new URL(
  '../../migrations/',
  import.meta.url,
));

/** The schema before partitioning: the repository's migrations up to 006. */
const BEFORE_PARTITIONING = [
  '001_init.sql',
  '002_accounts.sql',
  '003_api_keys.sql',
  '004_opt_outs.sql',
  '005_messages.sql',
  '006_message_batches.sql',
];

/** Migrates `scratch` with the repository's files up to 006 only, through a temporary folder. */
async function migrateBeforePartitioning(scratch: pg.Pool): Promise<void> {
  const directory = mkdtempSync(join(
    tmpdir(),
    'migrations-',
  ));

  try {
    for (const name of BEFORE_PARTITIONING) {
      copyFileSync(
        join(
          MIGRATIONS,
          name,
        ),
        join(
          directory,
          name,
        ),
      );
    }

    await migrate(
      scratch,
      directory,
    );
  } finally {
    rmSync(
      directory,
      {
        recursive: true,
        force: true,
      },
    );
  }
}

/** Inserts an account with raw SQL and gives its id. */
async function insertAccount(db: pg.Pool | pg.PoolClient): Promise<string> {
  const id = `acct-${randomUUID()}`;

  await db.query(
    "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Partitions Ltd', 1, 1)",
    [id],
  );

  return id;
}

/** Inserts a queued SMS created at `createdAt`, with its `accepted` event, and gives its id. */
async function insertMessage(
  db: pg.Pool | pg.PoolClient,
  accountId: string,
  createdAt: Date,
): Promise<string> {
  const id = `msg-${randomUUID()}`;

  await db.query(
    `INSERT INTO messages (id, account_id, channel, recipient, content, metadata, status, last_provider, scheduled_at, created_at)
     VALUES ($1, $2, 'sms', '+5511987654321', '{"text":"Hi"}', '{"order":"42"}', 'queued', 'twilio-sim', $3, $3)`,
    [
      id,
      accountId,
      createdAt,
    ],
  );

  await db.query(
    `INSERT INTO message_events (message_id, message_created_at, seq, type, at, attempt, provider, reason)
     VALUES ($1, $2, 1, 'accepted', $2, NULL, NULL, NULL), ($1, $2, 2, 'queued', $2, 1, 'twilio-sim', 'scheduled')`,
    [
      id,
      createdAt,
    ],
  );

  return id;
}

/** Inserts the outbox row of a message. */
async function insertOutbox(
  db: pg.Pool,
  messageId: string,
  createdAt: Date,
): Promise<void> {
  await db.query(
    `INSERT INTO outbox (message_id, message_created_at, partition_key, available_at)
     VALUES ($1, $2, 'acct', $2)`,
    [
      messageId,
      createdAt,
    ],
  );
}

/**
 * The row count and a checksum of every row of `table`, in primary key order, whatever the column
 * order. Null columns are left out, so a column a later migration adds, null on every old row (such
 * as `outbox.locked_until` in 010), leaves the checksum as it was.
 */
async function contentsOf(
  db: pg.Pool,
  table: string,
  primaryKey: string,
): Promise<{
  rows: number;
  checksum: string;
}> {
  const { rows: [row] } = await db.query<{
    rows: number;
    checksum: string;
  }>(`SELECT count(*)::int AS rows,
             md5(coalesce(string_agg(jsonb_strip_nulls(to_jsonb(row_data))::text, ',' ORDER BY ${primaryKey}), '')) AS checksum
        FROM ${table} row_data`);

  return row ?? {
    rows: 0,
    checksum: '',
  };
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

/** The partition the row of `table` with this `column` value is stored in. */
async function partitionHolding(
  db: pg.Pool | pg.PoolClient,
  table: string,
  column: string,
  value: string,
): Promise<string[]> {
  const { rows } = await db.query<{ name: string }>(
    `SELECT DISTINCT tableoid::regclass::text AS name FROM ${table} WHERE ${column} = $1`,
    [value],
  );

  return rows.map((row) => row.name);
}

/** `YYYY-MM` as the suffix of a partition name, `YYYY_MM`. */
function suffix(month: string): string {
  return month.replace(
    '-',
    '_',
  );
}

/** The first moment of the UTC month `count` months after the one holding `now`. */
function monthsAfter(
  now: Date,
  count: number,
): Date {
  return new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth() + count,
    1,
  ));
}

describe('007_partition_messages_by_month.sql', () => {
  it('keeps every row of messages, message_events and outbox, in the partition of its month', async () => {
    await withScratchDatabase(
      pool,
      async (scratch) => {
        await migrateBeforePartitioning(scratch);

        const accountId = await insertAccount(scratch);

        const createdAts = [
          new Date('2026-06-15T12:00:00Z'),
          new Date('2026-08-31T23:59:59.999Z'),
          new Date('2026-09-01T00:00:00Z'),
          new Date('2026-10-20T03:00:00-03:00'),
          new Date(),
        ];

        for (const createdAt of createdAts) {
          const messageId = await insertMessage(
            scratch,
            accountId,
            createdAt,
          );

          await insertOutbox(
            scratch,
            messageId,
            createdAt,
          );
        }

        const tables = [
          [
            'messages',
            'row_data.id, row_data.created_at',
          ],
          [
            'message_events',
            'row_data.message_id, row_data.message_created_at, row_data.seq',
          ],
          [
            'outbox',
            'row_data.message_id, row_data.message_created_at',
          ],
        ] as const;

        const before = await Promise.all(tables.map(([
          table,
          primaryKey,
        ]) => contentsOf(
          scratch,
          table,
          primaryKey,
        )));

        expect(await migrate(scratch)).toEqual([
          '007_partition_messages_by_month.sql',
          '008_opt_outs_primary_key.sql',
          '009_hot_query_indexes.sql',
          '010_outbox_claims.sql',
          '011_message_provider_message_id.sql',
          '012_messages_provider_message_index.sql',
          '013_webhooks.sql',
          '014_message_webhook_ids.sql',
          '015_webhook_deliveries.sql',
          '016_message_expires_at.sql',
          '017_webhook_delivery_attempts.sql',
          '018_webhook_delivery_manual_attempts.sql',
          '019_provider_idempotency_keys.sql',
          '020_webhook_deliveries_delivered_index.sql',
        ]);

        const after = await Promise.all(tables.map(([
          table,
          primaryKey,
        ]) => contentsOf(
          scratch,
          table,
          primaryKey,
        )));

        expect(before.map((contents) => contents.rows)).toEqual([
          5,
          10,
          5,
        ]);

        expect(after).toEqual(before);

        const { rows: placement } = await scratch.query<{
          partition: string;
          rows: number;
        }>('SELECT tableoid::regclass::text AS partition, count(*)::int AS rows FROM messages GROUP BY 1 ORDER BY 1');

        const currentMonth = monthsFrom(
          new Date(),
          1,
        )[0] ?? '';

        expect(placement).toEqual([
          {
            partition: 'messages_2026_06',
            rows: 1,
          },
          {
            partition: 'messages_2026_08',
            rows: 1,
          },
          {
            partition: 'messages_2026_09',
            rows: 1,
          },
          {
            partition: 'messages_2026_10',
            rows: 1,
          },
          {
            partition: `messages_${suffix(currentMonth)}`,
            rows: 1,
          },
        ].sort((
          left,
          right,
        ) => left.partition.localeCompare(right.partition)));

        const lastMonth = monthsFrom(
          new Date(),
          4,
        )[3] ?? '';

        for (const table of [
          'messages',
          'message_events',
        ]) {
          const partitions = await partitionsOf(
            scratch,
            table,
          );

          // The oldest month present, an empty month in between, and the
          // current month + 3.
          expect(partitions).toEqual(expect.arrayContaining([
            `${table}_2026_06`,
            `${table}_2026_07`,
            `${table}_${suffix(lastMonth)}`,
            `${table}_default`,
          ]));

          expect(partitions).not.toContain(`${table}_2026_05`);
        }

        const { rows: [defaults] } = await scratch.query<{ rows: number }>(
          'SELECT (SELECT count(*) FROM messages_default) + (SELECT count(*) FROM message_events_default) AS rows',
        );

        expect(Number(defaults?.rows)).toBe(0);
      },
    );
  });

  it('applies to an empty schema with the current month and the three after it', async () => {
    const months = monthsFrom(
      new Date(),
      4,
    );

    for (const table of [
      'messages',
      'message_events',
    ]) {
      expect(await partitionsOf(
        pool,
        table,
      )).toEqual(expect.arrayContaining([
        ...months.map((month) => `${table}_${suffix(month)}`),
        `${table}_default`,
      ]));
    }
  });

  it('partitions both tables by range on the creation time of the message', async () => {
    const { rows } = await pool.query<{
      table: string;
      key: string;
    }>(
      `SELECT relname AS table, pg_get_partkeydef(oid) AS key
         FROM pg_class
        WHERE relname IN ('messages', 'message_events')
        ORDER BY 1`,
    );

    expect(rows).toEqual([
      {
        table: 'message_events',
        key: 'RANGE (message_created_at)',
      },
      {
        table: 'messages',
        key: 'RANGE (created_at)',
      },
    ]);
  });

  it('keeps the keys, CHECKs, foreign keys and the append-only trigger on the parents', async () => {
    const { rows: constraints } = await pool.query<{ name: string }>(
      `SELECT conname AS name
         FROM pg_constraint
        WHERE conrelid IN ('messages'::regclass, 'message_events'::regclass, 'outbox'::regclass)
          AND conparentid = 0
        ORDER BY 1`,
    );

    expect(constraints.map((constraint) => constraint.name)).toEqual([
      'message_events_attempt_check',
      'message_events_message_id_message_created_at_fkey',
      'message_events_pkey',
      'message_events_seq_check',
      'message_events_type_check',
      'messages_account_id_fkey',
      'messages_attempts_check',
      'messages_batch_id_check',
      'messages_channel_check',
      'messages_content_check',
      'messages_id_check',
      'messages_metadata_check',
      'messages_pkey',
      'messages_provider_message_id_length',
      'messages_recipient_check',
      'messages_status_check',
      'messages_webhook_ids_cardinality',
      'outbox_attempts_check',
      'outbox_claim_complete',
      'outbox_message_id_message_created_at_fkey',
      'outbox_partition_key_check',
      'outbox_pkey',
    ]);

    const { rows: triggers } = await pool.query<{ name: string }>(
      "SELECT tgname AS name FROM pg_trigger WHERE tgrelid = 'message_events'::regclass AND NOT tgisinternal",
    );

    expect(triggers).toEqual([{ name: 'message_events_append_only' }]);

    const { rows: leftovers } = await pool.query<{ name: string }>(
      "SELECT relname AS name FROM pg_class WHERE relname LIKE '%unpartitioned%'",
    );

    expect(leftovers).toEqual([]);
  });

  it('stores a row whose month has no partition in the default partition', async () => {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const accountId = await insertAccount(client);
      const createdAt = new Date('2100-01-15T12:00:00Z');

      const messageId = await insertMessage(
        client,
        accountId,
        createdAt,
      );

      expect(await partitionHolding(
        client,
        'messages',
        'id',
        messageId,
      )).toEqual(['messages_default']);

      expect(await partitionHolding(
        client,
        'message_events',
        'message_id',
        messageId,
      )).toEqual(['message_events_default']);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('008_opt_outs_primary_key.sql', () => {
  it('keys opt_outs by id alone, and keeps the unique key on (account_id, channel, recipient)', async () => {
    const { rows } = await pool.query<{
      name: string;
      definition: string;
    }>(
      `SELECT conname AS name, pg_get_constraintdef(oid) AS definition
         FROM pg_constraint
        WHERE conrelid = 'opt_outs'::regclass AND contype IN ('p', 'u')
        ORDER BY 1`,
    );

    expect(rows).toEqual([
      {
        name: 'opt_outs_account_id_channel_recipient_key',
        definition: 'UNIQUE (account_id, channel, recipient)',
      },
      {
        name: 'opt_outs_pkey',
        definition: 'PRIMARY KEY (id)',
      },
    ]);
  });
});

describe('npm run maintenance', () => {
  it('creates the months ahead once, then finds them, and a row of month + 3 lands in its partition', async () => {
    await withScratchDatabase(
      pool,
      async (scratch) => {
        await migrate(scratch);

        const maintenance = new PostgresDatabaseMaintenance(scratch);

        // Six months ahead, so every month it prepares is one the migration did not.
        const clock = new FakeClock(monthsAfter(
          new Date(),
          6,
        ));

        const first = await runMaintenance({
          maintenance,
          clock,
          retentionMonths: 6,
        });

        if (first.status !== 'ran') {
          throw new Error('maintenance did not run');
        }

        expect(first.partitions).toHaveLength(8);
        expect(first.partitions.every((outcome) => outcome.status === 'created')).toBe(true);
        expect(first.blocked).toEqual([]);

        const second = await runMaintenance({
          maintenance,
          clock,
          retentionMonths: 6,
        });

        if (second.status !== 'ran') {
          throw new Error('maintenance did not run');
        }

        expect(second.partitions.map((outcome) => outcome.status)).toEqual(Array.from(
          { length: 8 },
          () => 'exists',
        ));

        const monthPlusThree = monthsFrom(
          clock.now(),
          4,
        )[3] ?? '';

        const createdAt = new Date(`${monthPlusThree}-15T12:00:00Z`);

        const messageId = await insertMessage(
          scratch,
          await insertAccount(scratch),
          createdAt,
        );

        expect(await partitionHolding(
          scratch,
          'messages',
          'id',
          messageId,
        )).toEqual([`messages_${suffix(monthPlusThree)}`]);

        expect(await partitionHolding(
          scratch,
          'message_events',
          'message_id',
          messageId,
        )).toEqual([`message_events_${suffix(monthPlusThree)}`]);

        // The trigger reaches the partitions maintenance created.
        await expect(scratch.query(
          'DELETE FROM message_events WHERE message_id = $1',
          [messageId],
        )).rejects.toMatchObject({ code: '23001' });
      },
    );
  });

  it('reports a month whose rows sit in the default partition as blocked, run after run, and leaves them there', async () => {
    await withScratchDatabase(
      pool,
      async (scratch) => {
        await migrate(scratch);

        const accountId = await insertAccount(scratch);
        const createdAt = new Date('2100-01-15T12:00:00Z');

        const { rows: [message] } = await scratch.query<{ id: string }>(
          `INSERT INTO messages (id, account_id, channel, recipient, content, status, created_at)
           VALUES ($1, $2, 'sms', '+5511987654321', '{"text":"Hi"}', 'queued', $3)
           RETURNING id`,
          [
            `msg-${randomUUID()}`,
            accountId,
            createdAt,
          ],
        );

        const maintenance = new PostgresDatabaseMaintenance(scratch);

        expect(await maintenance.ensureMonthlyPartitions(['2100-01'])).toEqual([
          {
            table: 'messages',
            month: '2100-01',
            status: 'blocked',
          },
          {
            table: 'message_events',
            month: '2100-01',
            status: 'created',
          },
        ]);

        expect(await maintenance.ensureMonthlyPartitions(['2100-01'])).toEqual([
          {
            table: 'messages',
            month: '2100-01',
            status: 'blocked',
          },
          {
            table: 'message_events',
            month: '2100-01',
            status: 'exists',
          },
        ]);

        expect(await partitionHolding(
          scratch,
          'messages',
          'id',
          message?.id ?? '',
        )).toEqual(['messages_default']);
      },
    );
  });

  it('refuses a table that is not partitioned by month', async () => {
    await expect(pool.query("SELECT ensure_monthly_partition('accounts', '2027-01-01')")).rejects.toMatchObject({ code: '22023' });
  });
});
