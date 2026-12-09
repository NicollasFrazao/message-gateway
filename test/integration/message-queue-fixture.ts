import type pg from 'pg';
import { PostgresMessageQueue } from '../../src/infrastructure/postgres-message-queue.js';
import type { MessageQueueFixture } from '../contract/message-queue.contract.js';
import { QUEUE_TIMING } from '../contract/message-queue.contract.js';
import { FakeClock, ManualTimer } from '../support/fakes.js';

const ACCOUNT_ID = 'acct-queue';

/** Adds `count` queued messages of {@link ACCOUNT_ID} and their outbox rows, due a millisecond apart up to `now`. */
async function addDue(
  pool: pg.Pool,
  now: Date,
  count: number,
): Promise<string[]> {
  const { rows } = await pool.query<{
    id: string;
    available_at: Date;
  }>(
    `WITH added AS (
       INSERT INTO messages (id, account_id, channel, recipient, content, status, created_at)
       SELECT 'msg-' || gen_random_uuid(), $1, 'sms', '+5511987654321', '{"text":"Hi"}', 'queued', $2
         FROM generate_series(1, $3) AS step
       RETURNING id, created_at
     ),
     numbered AS (
       SELECT id, created_at, row_number() OVER (ORDER BY id) AS step FROM added
     )
     INSERT INTO outbox (message_id, message_created_at, partition_key, available_at)
     SELECT id, created_at, $1, $2::timestamptz - ($3 - step) * interval '1 millisecond'
       FROM numbered
     RETURNING message_id AS id, available_at`,
    [
      ACCOUNT_ID,
      now,
      count,
    ],
  );

  return rows
    .toSorted((
      left,
      right,
    ) => left.available_at.getTime() - right.available_at.getTime())
    .map((row) => row.id);
}

/**
 * Creates the account the queued messages belong to on `pool`, a migrated database no other test
 * writes to, and gives the contract's fixture over it.
 */
export async function postgresQueueFixture(pool: pg.Pool): Promise<MessageQueueFixture> {
  await pool.query(
    "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Queue', 1, 1)",
    [ACCOUNT_ID],
  );

  // The database's now() measures the age in stats(), so the fake clock starts at the real time.
  const clock = new FakeClock(new Date());
  const timer = new ManualTimer();

  return {
    newQueue: () => new PostgresMessageQueue(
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
    rows: async () => {
      const { rows } = await pool.query<{
        message_id: string;
        attempts: number;
        available_at: Date;
        is_claimed: boolean;
      }>('SELECT message_id, attempts, available_at, locked_until IS NOT NULL AS is_claimed FROM outbox ORDER BY available_at');

      return rows.map((row) => ({
        messageId: row.message_id,
        attempts: row.attempts,
        availableAt: row.available_at,
        isClaimed: row.is_claimed,
      }));
    },
  };
}
