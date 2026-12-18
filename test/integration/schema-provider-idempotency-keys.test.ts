import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { testPool } from './helpers.js';

const pool = testPool();

afterAll(async () => {
  await pool.end();
});

/** The columns a test row may set; the rest default to a valid claimed row under a fresh key. */
interface KeyColumns {
  provider?: string;
  idempotencyKey?: string;
  status?: string;
  providerMessageId?: string | null;
  reason?: string | null;
  claimedAt?: string;
  claimExpiresAt?: string;
}

/** Inserts a row with raw SQL and gives its idempotency key. */
async function insertKey(columns: KeyColumns = {}): Promise<string> {
  const idempotencyKey = columns.idempotencyKey ?? `msg-${randomUUID()}:1`;

  await pool.query(
    `INSERT INTO provider_idempotency_keys (provider, idempotency_key, status, provider_message_id, reason,
                                            claimed_at, claim_expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      columns.provider ?? 'ses',
      idempotencyKey,
      columns.status ?? 'claimed',
      columns.providerMessageId ?? null,
      columns.reason ?? null,
      columns.claimedAt ?? '2026-12-18T10:00:00Z',
      columns.claimExpiresAt ?? '2026-12-18T10:00:30Z',
    ],
  );

  return idempotencyKey;
}

describe('provider_idempotency_keys constraints', () => {
  it('accepts a claimed, an accepted and a permanently refused send', async () => {
    await expect(insertKey()).resolves.toEqual(expect.any(String));

    await expect(insertKey({
      status: 'accepted',
      providerMessageId: 'ses-0001',
    })).resolves.toEqual(expect.any(String));

    await expect(insertKey({
      status: 'permanent_error',
      reason: 'MessageRejected',
    })).resolves.toEqual(expect.any(String));
  });

  it.each([
    [
      'an unknown status',
      { status: 'sent' },
      'provider_idempotency_keys_status_check',
    ],
    [
      'a provider name that is not a configured one',
      { provider: 'Amazon SES' },
      'provider_idempotency_keys_provider_check',
    ],
    [
      'an empty idempotency key',
      { idempotencyKey: '' },
      'provider_idempotency_keys_idempotency_key_check',
    ],
    [
      'an idempotency key over 255 characters',
      { idempotencyKey: 'k'.repeat(256) },
      'provider_idempotency_keys_idempotency_key_check',
    ],
    [
      'a provider message id over 256 characters',
      {
        status: 'accepted',
        providerMessageId: 'p'.repeat(257),
      },
      'provider_idempotency_keys_provider_message_id_check',
    ],
    [
      'an empty reason',
      {
        status: 'permanent_error',
        reason: '',
      },
      'provider_idempotency_keys_reason_check',
    ],
    [
      'a claim that expires when it is taken',
      { claimExpiresAt: '2026-12-18T10:00:00Z' },
      'provider_idempotency_keys_claim_window',
    ],
    [
      'an accepted send without its provider message id',
      { status: 'accepted' },
      'provider_idempotency_keys_outcome',
    ],
    [
      'an accepted send with a reason',
      {
        status: 'accepted',
        providerMessageId: 'ses-0001',
        reason: 'MessageRejected',
      },
      'provider_idempotency_keys_outcome',
    ],
    [
      'a refused send without its reason',
      { status: 'permanent_error' },
      'provider_idempotency_keys_outcome',
    ],
    [
      'a claimed send with a provider message id',
      { providerMessageId: 'ses-0001' },
      'provider_idempotency_keys_outcome',
    ],
  ])('refuses %s', async (
    _case,
    columns,
    constraint,
  ) => {
    await expect(insertKey(columns)).rejects.toMatchObject({ constraint });
  });

  it('refuses a second row with the same provider and key, and accepts the key under another provider', async () => {
    const idempotencyKey = await insertKey();

    await expect(insertKey({ idempotencyKey })).rejects.toMatchObject({ constraint: 'provider_idempotency_keys_pkey' });

    await expect(insertKey({
      provider: 'sns',
      idempotencyKey,
    })).resolves.toBe(idempotencyKey);
  });

  it('comments the table and every column', async () => {
    const { rows } = await pool.query<{
      column: string;
      comment: string | null;
    }>(
      `SELECT attname AS column, col_description(attrelid, attnum) AS comment
         FROM pg_attribute
        WHERE attrelid = 'provider_idempotency_keys'::regclass AND attnum > 0 AND NOT attisdropped`,
    );

    const { rows: [table] } = await pool.query<{ comment: string | null }>(
      "SELECT obj_description('provider_idempotency_keys'::regclass, 'pg_class') AS comment",
    );

    expect(table?.comment).toEqual(expect.any(String));

    expect(rows.map((row) => row.column).toSorted((
      left,
      right,
    ) => left.localeCompare(right))).toEqual([
      'claim_expires_at',
      'claimed_at',
      'idempotency_key',
      'provider',
      'provider_message_id',
      'reason',
      'status',
    ]);

    expect(rows.every((row) => row.comment !== null)).toBe(true);
  });
});
