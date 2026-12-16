import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testPool } from './helpers.js';

const pool = testPool();

let deliveryId = '';

beforeAll(async () => {
  const accountId = `acct-${randomUUID()}`;
  const webhookId = `wh-${randomUUID()}`;

  deliveryId = `whd-${randomUUID()}`;

  await pool.query(
    "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Attempts Ltd', 1, 1)",
    [accountId],
  );

  await pool.query(
    "INSERT INTO webhooks (id, account_id, url, secret) VALUES ($1, $2, 'https://example.com/hooks', 'whsec_secret')",
    [
      webhookId,
      accountId,
    ],
  );

  await pool.query(
    `INSERT INTO webhook_deliveries (id, account_id, webhook_id, event_id, event_type, message_id,
                                     message_created_at, payload, available_at)
     VALUES ($1, $2, $3, 'evt', 'message.sent', 'msg', now(), '{}', now())`,
    [
      deliveryId,
      accountId,
      webhookId,
    ],
  );
});

afterAll(async () => {
  await pool.end();
});

/** The columns a test row may set; the rest default to a valid attempt. */
interface AttemptColumns {
  deliveryId?: string;
  attempt?: number;
  statusCode?: number | null;
  reason?: string | null;
  durationMs?: number;
}

let nextAttempt = 1;

/** Inserts an attempt with raw SQL, numbered after the last one unless told otherwise, and gives its number. */
async function insertAttempt(columns: AttemptColumns = {}): Promise<number> {
  const attempt = columns.attempt ?? nextAttempt;

  nextAttempt += 1;

  await pool.query(
    `INSERT INTO webhook_delivery_attempts (delivery_id, attempt, at, status_code, reason, duration_ms)
     VALUES ($1, $2, now(), $3, $4, $5)`,
    [
      columns.deliveryId ?? deliveryId,
      attempt,
      columns.statusCode ?? null,
      columns.reason ?? null,
      columns.durationMs ?? 0,
    ],
  );

  return attempt;
}

describe('webhook_delivery_attempts constraints', () => {
  it('accepts an answered attempt and one with no answer', async () => {
    await expect(insertAttempt({ statusCode: 200 })).resolves.toEqual(expect.any(Number));

    await expect(insertAttempt({
      reason: 'timeout',
      durationMs: 10_000,
    })).resolves.toEqual(expect.any(Number));
  });

  it.each([
    [
      'attempt 0',
      { attempt: 0 },
      'webhook_delivery_attempts_attempt_check',
    ],
    [
      'a negative duration',
      { durationMs: -1 },
      'webhook_delivery_attempts_duration_ms_check',
    ],
    [
      'an unknown delivery',
      { deliveryId: `whd-${randomUUID()}` },
      'webhook_delivery_attempts_delivery_id_fkey',
    ],
  ])('refuses %s', async (
    _case,
    columns,
    constraint,
  ) => {
    await expect(insertAttempt(columns)).rejects.toMatchObject({ constraint });
  });

  it('refuses a second row with the same delivery and attempt number', async () => {
    const attempt = await insertAttempt();

    await expect(insertAttempt({ attempt })).rejects.toMatchObject({ constraint: 'webhook_delivery_attempts_pkey' });
  });

  it('comments the table and every column', async () => {
    const { rows } = await pool.query<{
      column: string;
      comment: string | null;
    }>(
      `SELECT attname AS column, col_description(attrelid, attnum) AS comment
         FROM pg_attribute
        WHERE attrelid = 'webhook_delivery_attempts'::regclass AND attnum > 0 AND NOT attisdropped`,
    );

    const { rows: [table] } = await pool.query<{ comment: string | null }>(
      "SELECT obj_description('webhook_delivery_attempts'::regclass, 'pg_class') AS comment",
    );

    expect(table?.comment).toEqual(expect.any(String));

    expect(rows.map((row) => row.column).toSorted((
      left,
      right,
    ) => left.localeCompare(right))).toEqual([
      'at',
      'attempt',
      'delivery_id',
      'duration_ms',
      'reason',
      'status_code',
    ]);

    expect(rows.every((row) => row.comment !== null)).toBe(true);
  });
});
