import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { testPool } from './helpers.js';

const pool = testPool();

afterAll(async () => {
  await pool.end();
});

/** Inserts an account with raw SQL and gives its id. */
async function insertAccount(): Promise<string> {
  const id = `acct-${randomUUID()}`;

  await pool.query(
    "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Opt-outs Ltd', 1, 1)",
    [id],
  );

  return id;
}

/** Inserts an opt-out with raw SQL; the columns default to a valid row of a new account. */
async function insertOptOut(columns: {
  id?: string;
  accountId?: string;
  channel?: string;
  recipient?: string;
  createdAt?: Date;
} = {}): Promise<void> {
  await pool.query(
    'INSERT INTO opt_outs (id, account_id, channel, recipient, created_at) VALUES ($1, $2, $3, $4, $5)',
    [
      columns.id ?? `opt-${randomUUID()}`,
      columns.accountId ?? await insertAccount(),
      columns.channel ?? 'sms',
      columns.recipient ?? '+5511987654321',
      columns.createdAt ?? new Date('2026-12-07T10:00:00Z'),
    ],
  );
}

describe('opt_outs constraints', () => {
  it('accepts a valid row and fills created_at when left out', async () => {
    const accountId = await insertAccount();

    await pool.query(
      "INSERT INTO opt_outs (id, account_id, channel, recipient) VALUES ($1, $2, 'email', 'jane@example.com')",
      [
        `opt-${randomUUID()}`,
        accountId,
      ],
    );

    const { rows } = await pool.query<{ created_at: Date }>(
      'SELECT created_at FROM opt_outs WHERE account_id = $1',
      [accountId],
    );

    expect(rows[0]?.created_at).toBeInstanceOf(Date);
  });

  it.each([
    [
      'an unknown channel',
      { channel: 'fax' },
      'opt_outs_channel_check',
    ],
    [
      'an empty id',
      { id: '' },
      'opt_outs_id_check',
    ],
    [
      'an id of 129 characters',
      { id: 'o'.repeat(129) },
      'opt_outs_id_check',
    ],
    [
      'an empty recipient',
      { recipient: '' },
      'opt_outs_recipient_check',
    ],
    [
      'a recipient with surrounding whitespace',
      { recipient: ' +5511987654321' },
      'opt_outs_recipient_check',
    ],
    [
      'a recipient of 4097 characters',
      { recipient: 't'.repeat(4097) },
      'opt_outs_recipient_check',
    ],
    [
      'an unknown account',
      { accountId: `acct-${randomUUID()}` },
      'opt_outs_account_id_fkey',
    ],
  ])('refuses %s', async (
    _case,
    columns,
    constraint,
  ) => {
    await expect(insertOptOut(columns)).rejects.toMatchObject({ constraint });
  });

  it('refuses a second opt-out of the same recipient on the same channel in the same account', async () => {
    const accountId = await insertAccount();

    await insertOptOut({ accountId });

    await expect(insertOptOut({ accountId })).rejects.toMatchObject({ constraint: 'opt_outs_account_id_channel_recipient_key' });
  });

  it('accepts the same recipient on another channel or in another account', async () => {
    const accountId = await insertAccount();

    await insertOptOut({
      accountId,
      channel: 'email',
      recipient: 'jane@example.com',
    });

    await expect(insertOptOut({
      accountId,
      channel: 'push',
      recipient: 'jane@example.com',
    })).resolves.toBeUndefined();

    await expect(insertOptOut({
      channel: 'email',
      recipient: 'jane@example.com',
    })).resolves.toBeUndefined();
  });

  it('keys rows by (id, created_at), ready for partitioning by created_at', async () => {
    const id = `opt-${randomUUID()}`;
    const createdAt = new Date('2026-12-07T10:00:00Z');

    await insertOptOut({
      id,
      createdAt,
    });

    await expect(insertOptOut({
      id,
      createdAt,
    })).rejects.toMatchObject({ constraint: 'opt_outs_pkey' });

    const { rows } = await pool.query<{ columns: string }>(
      `SELECT string_agg(attribute.attname, ',' ORDER BY key.ordinality) AS columns
       FROM pg_index index
       CROSS JOIN LATERAL unnest(index.indkey) WITH ORDINALITY AS key(attnum, ordinality)
       JOIN pg_attribute attribute ON attribute.attrelid = index.indrelid AND attribute.attnum = key.attnum
       WHERE index.indrelid = 'opt_outs'::regclass AND index.indisprimary`,
    );

    expect(rows[0]?.columns).toBe('id,created_at');
  });

  it('indexes (account_id, channel, created_at, id) for listing', async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'opt_outs' AND indexname = 'opt_outs_account_channel_created'",
    );

    expect(rows[0]?.indexdef).toContain('(account_id, channel, created_at, id)');
  });
});
