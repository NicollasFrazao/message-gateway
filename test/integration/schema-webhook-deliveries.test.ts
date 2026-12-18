import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testPool } from './helpers.js';

const pool = testPool();

let webhookId = '';

beforeAll(async () => {
  const accountId = `acct-${randomUUID()}`;

  webhookId = `wh-${randomUUID()}`;

  await pool.query(
    "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Deliveries Ltd', 1, 1)",
    [accountId],
  );

  await pool.query(
    "INSERT INTO webhooks (id, account_id, url, secret) VALUES ($1, $2, 'https://example.com/hooks', 'whsec_secret')",
    [
      webhookId,
      accountId,
    ],
  );
});

afterAll(async () => {
  await pool.end();
});

/** The columns a test row may set; the rest default to a valid pending row. */
interface DeliveryColumns {
  id?: string;
  webhookId?: string;
  eventId?: string;
  eventType?: string;
  attempts?: number;
  status?: string;
  lockedUntil?: Date | null;
  claimToken?: string | null;
  attemptLimit?: number | null;
  deadlineAt?: Date | null;
}

/** Inserts a delivery with raw SQL and gives its id. */
async function insertDelivery(columns: DeliveryColumns = {}): Promise<string> {
  const id = columns.id ?? `whd-${randomUUID()}`;

  await pool.query(
    `INSERT INTO webhook_deliveries (id, account_id, webhook_id, event_id, event_type, message_id,
                                     message_created_at, payload, attempts, available_at, status,
                                     locked_until, claim_token, attempt_limit, deadline_at)
     VALUES ($1, 'acct', $2, $3, $4, $5, '2026-12-07T10:00:00Z', '{"id":"evt"}', $6, now(), $7, $8, $9,
             $10, $11)`,
    [
      id,
      columns.webhookId ?? webhookId,
      columns.eventId ?? `evt-${randomUUID()}`,
      columns.eventType ?? 'message.queued',
      // A message id no row of messages has: there is no foreign key to the partitioned table.
      `msg-${randomUUID()}`,
      columns.attempts ?? 0,
      columns.status ?? 'pending',
      columns.lockedUntil ?? null,
      columns.claimToken ?? null,
      columns.attemptLimit ?? null,
      columns.deadlineAt ?? null,
    ],
  );

  return id;
}

describe('webhook_deliveries constraints', () => {
  it('accepts a valid row of an unknown message and fills its defaults', async () => {
    const id = await insertDelivery();

    const { rows: [row] } = await pool.query<{
      attempts: number;
      status: string;
      last_status_code: number | null;
      reason: string | null;
      attempt_limit: number | null;
      deadline_at: Date | null;
      created_at: Date;
      updated_at: Date;
    }>(
      `INSERT INTO webhook_deliveries (id, account_id, webhook_id, event_id, event_type, message_id,
                                       message_created_at, payload, available_at)
       VALUES ($1, 'acct', $2, 'evt', 'message.sent', 'msg', now(), '{}', now())
       RETURNING attempts, status, last_status_code, reason, attempt_limit, deadline_at, created_at, updated_at`,
      [
        `${id}-defaults`,
        webhookId,
      ],
    );

    expect(row).toMatchObject({
      attempts: 0,
      status: 'pending',
      last_status_code: null,
      reason: null,
      attempt_limit: null,
      deadline_at: null,
    });

    expect(row?.created_at).toBeInstanceOf(Date);
    expect(row?.updated_at).toBeInstanceOf(Date);
  });

  it.each([
    'pending',
    'delivered',
    'failed',
    'cancelled',
  ])('accepts the status %s', async (status) => {
    await expect(insertDelivery({ status })).resolves.toEqual(expect.any(String));
  });

  it('accepts and keeps the attempt limit and the deadline of a manual attempt', async () => {
    const deadlineAt = new Date('2026-12-19T10:00:00Z');

    const id = await insertDelivery({
      attemptLimit: 1,
      deadlineAt,
    });

    const { rows: [row] } = await pool.query<{
      attempt_limit: number | null;
      deadline_at: Date | null;
    }>(
      'SELECT attempt_limit, deadline_at FROM webhook_deliveries WHERE id = $1',
      [id],
    );

    expect(row).toEqual({
      attempt_limit: 1,
      deadline_at: deadlineAt,
    });
  });

  it('keeps both manual-attempt columns nullable', async () => {
    const { rows } = await pool.query<{
      name: string;
      type: string;
      nullable: string;
    }>(
      `SELECT column_name AS name, data_type AS type, is_nullable AS nullable
         FROM information_schema.columns
        WHERE table_name = 'webhook_deliveries' AND column_name IN ('attempt_limit', 'deadline_at')
        ORDER BY column_name`,
    );

    expect(rows).toEqual([
      {
        name: 'attempt_limit',
        type: 'integer',
        nullable: 'YES',
      },
      {
        name: 'deadline_at',
        type: 'timestamp with time zone',
        nullable: 'YES',
      },
    ]);
  });

  it('accepts a complete claim', async () => {
    await expect(insertDelivery({
      lockedUntil: new Date('2026-12-10T10:00:30Z'),
      claimToken: randomUUID(),
    })).resolves.toEqual(expect.any(String));
  });

  it.each([
    [
      'an empty id',
      { id: '' },
      'webhook_deliveries_id_check',
    ],
    [
      'an id of 129 characters',
      { id: 'd'.repeat(129) },
      'webhook_deliveries_id_check',
    ],
    [
      'an empty event id',
      { eventId: '' },
      'webhook_deliveries_event_id_check',
    ],
    [
      'an event type outside message.*',
      { eventType: 'webhook.created' },
      'webhook_deliveries_event_type_check',
    ],
    [
      'negative attempts',
      { attempts: -1 },
      'webhook_deliveries_attempts_check',
    ],
    [
      'an attempt limit of 0',
      { attemptLimit: 0 },
      'webhook_deliveries_attempt_limit_check',
    ],
    [
      'an unknown status',
      { status: 'sent' },
      'webhook_deliveries_status_check',
    ],
    [
      'a lease without its claim token',
      { lockedUntil: new Date('2026-12-10T10:00:30Z') },
      'webhook_deliveries_claim_complete',
    ],
    [
      'a claim token without its lease',
      { claimToken: randomUUID() },
      'webhook_deliveries_claim_complete',
    ],
    [
      'an unknown webhook',
      { webhookId: `wh-${randomUUID()}` },
      'webhook_deliveries_webhook_id_fkey',
    ],
  ])('refuses %s', async (
    _case,
    columns,
    constraint,
  ) => {
    await expect(insertDelivery(columns)).rejects.toMatchObject({ constraint });
  });

  it('refuses a second delivery with the same id', async () => {
    const id = await insertDelivery();

    await expect(insertDelivery({ id })).rejects.toMatchObject({ constraint: 'webhook_deliveries_pkey' });
  });

  it('has no foreign key to messages, so a month of messages can be dropped under its deliveries', async () => {
    const { rows } = await pool.query<{ referenced: string }>(
      `SELECT confrelid::regclass::text AS referenced
         FROM pg_constraint
        WHERE conrelid = 'webhook_deliveries'::regclass AND contype = 'f'`,
    );

    expect(rows.map((row) => row.referenced)).toEqual(['webhooks']);
  });

  it('indexes the delivered rows by updated_at, the pending rows by available_at, and the rows of a webhook in (created_at, id) order', async () => {
    const { rows } = await pool.query<{
      name: string;
      definition: string;
    }>(
      `SELECT indexname AS name, indexdef AS definition
         FROM pg_indexes
        WHERE tablename = 'webhook_deliveries' AND indexname <> 'webhook_deliveries_pkey'
        ORDER BY indexname`,
    );

    expect(rows.map((row) => row.name)).toEqual([
      'webhook_deliveries_delivered_updated_at',
      'webhook_deliveries_pending_available_at',
      'webhook_deliveries_webhook_created',
    ]);

    expect(rows[0]?.definition).toMatch(/\(updated_at\) WHERE \(status = 'delivered'::text\)$/u);
    expect(rows[1]?.definition).toMatch(/\(available_at\) WHERE \(status = 'pending'::text\)$/u);
    expect(rows[2]?.definition).toMatch(/\(webhook_id, created_at, id\)$/u);
  });
});
