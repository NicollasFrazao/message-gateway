import { createHash, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { testPool } from './helpers.js';

const pool = testPool();

afterAll(async () => {
  await pool.end();
});

/** Inserts an account with raw SQL; the columns default to a valid row. */
async function insertAccount(columns: {
  id?: string;
  name?: string;
  rate?: number;
  burst?: number;
} = {}): Promise<string> {
  const id = columns.id ?? `acct-${randomUUID()}`;

  await pool.query(
    'INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, $2, $3, $4)',
    [
      id,
      columns.name ?? 'Schema Ltd',
      columns.rate ?? 5,
      columns.burst ?? 10,
    ],
  );

  return id;
}

/** Inserts an API key with raw SQL; the columns default to a valid row for `accountId`. */
async function insertKey(
  accountId: string,
  columns: {
    hash?: Buffer;
    createdAt?: Date;
    revokedAt?: Date | null;
  } = {},
): Promise<void> {
  await pool.query(
    'INSERT INTO api_keys (id, account_id, key_hash, key_prefix, created_at, revoked_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [
      `key-${randomUUID()}`,
      accountId,
      columns.hash ?? createHash('sha256').update(randomUUID()).digest(),
      'mgw_abcdefgh',
      columns.createdAt ?? new Date('2026-12-06T10:00:00Z'),
      columns.revokedAt ?? null,
    ],
  );
}

describe('accounts constraints', () => {
  it('accepts a valid row and fills created_at', async () => {
    const id = await insertAccount({ burst: 5 });

    const { rows } = await pool.query<{ created_at: Date }>(
      'SELECT created_at FROM accounts WHERE id = $1',
      [id],
    );

    expect(rows[0]?.created_at).toBeInstanceOf(Date);
  });

  it.each([
    [
      'a burst below the rate',
      {
        rate: 5,
        burst: 4,
      },
      'accounts_check',
    ],
    [
      'a rate of 0',
      {
        rate: 0,
        burst: 0,
      },
      'accounts_rate_limit_per_sec_check',
    ],
    [
      'an empty id',
      { id: '' },
      'accounts_id_check',
    ],
    [
      'an id of 129 characters',
      { id: 'a'.repeat(129) },
      'accounts_id_check',
    ],
    [
      'a blank name',
      { name: '   ' },
      'accounts_name_check',
    ],
    [
      'a name of 201 characters',
      { name: 'n'.repeat(201) },
      'accounts_name_check',
    ],
  ])('refuses %s', async (
    _case,
    columns,
    constraint,
  ) => {
    await expect(insertAccount(columns)).rejects.toMatchObject({ constraint });
  });

  it('refuses a duplicate id', async () => {
    const id = await insertAccount();

    await expect(insertAccount({ id })).rejects.toMatchObject({ constraint: 'accounts_pkey' });
  });
});

describe('api_keys constraints', () => {
  it('accepts a valid row', async () => {
    await expect(insertKey(await insertAccount())).resolves.toBeUndefined();
  });

  it.each([
    [
      '31 bytes',
      31,
    ],
    [
      '33 bytes',
      33,
    ],
  ])('refuses a hash of %s', async (
    _case,
    size,
  ) => {
    await expect(insertKey(
      await insertAccount(),
      { hash: Buffer.alloc(size) },
    )).rejects.toMatchObject({ constraint: 'api_keys_key_hash_check' });
  });

  it('refuses a duplicate hash', async () => {
    const accountId = await insertAccount();
    const hash = createHash('sha256').update(randomUUID()).digest();

    await insertKey(
      accountId,
      { hash },
    );

    await expect(insertKey(
      accountId,
      { hash },
    )).rejects.toMatchObject({ constraint: 'api_keys_key_hash_key' });
  });

  it('refuses a key for an unknown account', async () => {
    await expect(insertKey(`acct-${randomUUID()}`)).rejects.toMatchObject({ constraint: 'api_keys_account_id_fkey' });
  });

  it('refuses a revocation before the creation', async () => {
    await expect(insertKey(
      await insertAccount(),
      {
        createdAt: new Date('2026-12-06T10:00:00Z'),
        revokedAt: new Date('2026-12-06T09:59:59Z'),
      },
    )).rejects.toMatchObject({ constraint: 'api_keys_check' });
  });
});
