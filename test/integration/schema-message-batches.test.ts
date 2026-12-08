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
    "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Batches Ltd', 1, 1)",
    [id],
  );

  return id;
}

/** The columns of a `message_batches` row a test may set. */
interface BatchColumns {
  id?: string;
  accountId?: string;
  itemCount?: number;
  accepted?: number;
  replayed?: number;
  rejected?: number;
  invalid?: number;
  results?: string;
  createdAt?: Date;
}

/** `count` results, as the column stores them. */
function results(count: number): string {
  return JSON.stringify(Array.from(
    { length: count },
    () => ({
      outcome: 'accepted',
      messageId: 'm',
    }),
  ));
}

/** Inserts a batch with raw SQL; the columns default to a valid batch of two accepted items. */
async function insertBatch(columns: BatchColumns = {}): Promise<void> {
  await pool.query(
    `INSERT INTO message_batches
       (id, account_id, item_count, accepted_count, replayed_count, rejected_count, invalid_count, results, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      columns.id ?? `batch-${randomUUID()}`,
      columns.accountId ?? await insertAccount(),
      columns.itemCount ?? 2,
      columns.accepted ?? 2,
      columns.replayed ?? 0,
      columns.rejected ?? 0,
      columns.invalid ?? 0,
      columns.results ?? results(columns.itemCount ?? 2),
      columns.createdAt ?? new Date('2026-12-08T10:00:00Z'),
    ],
  );
}

describe('message_batches constraints', () => {
  it('accepts a batch of 1000 items whose counts add up', async () => {
    await expect(insertBatch({
      itemCount: 1000,
      accepted: 997,
      replayed: 1,
      rejected: 1,
      invalid: 1,
    })).resolves.toBeUndefined();
  });

  it.each([
    [
      'no item',
      {
        itemCount: 0,
        accepted: 0,
      },
      'message_batches_item_count_check',
    ],
    [
      '1001 items',
      {
        itemCount: 1001,
        accepted: 1001,
      },
      'message_batches_item_count_check',
    ],
    [
      'a negative count',
      {
        accepted: 3,
        invalid: -1,
      },
      'message_batches_invalid_count_check',
    ],
    [
      'counts that do not add up to the item count',
      { accepted: 1 },
      'message_batches_counts_sum',
    ],
    [
      'fewer results than items',
      { results: results(1) },
      'message_batches_one_result_per_item',
    ],
    [
      'results that are not an array',
      { results: '{"outcome":"accepted"}' },
      'message_batches_one_result_per_item',
    ],
    [
      'an unknown account',
      { accountId: `acct-${randomUUID()}` },
      'message_batches_account_id_fkey',
    ],
    [
      'an empty id',
      { id: '' },
      'message_batches_id_check',
    ],
  ])('refuses %s', async (
    _case,
    columns: BatchColumns,
    constraint,
  ) => {
    await expect(insertBatch(columns)).rejects.toMatchObject({ constraint });
  });

  it('keys a batch by id and creation time, and indexes it per account in creation order', async () => {
    const accountId = await insertAccount();
    const createdAt = new Date('2026-12-08T11:00:00Z');

    await insertBatch({
      id: 'batch-twice',
      accountId,
      createdAt,
    });

    await expect(insertBatch({
      id: 'batch-twice',
      accountId,
      createdAt,
    })).rejects.toMatchObject({ constraint: 'message_batches_pkey' });

    const { rows } = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'message_batches' AND indexname = 'message_batches_account_created'",
    );

    expect(rows[0]?.indexdef).toContain('(account_id, created_at, id)');
  });
});

describe('idempotency_keys namespaces', () => {
  /** Inserts a key with raw SQL in `namespace`. */
  async function insertKey(
    accountId: string,
    namespace: string,
    resourceId: string | null = null,
  ): Promise<void> {
    await pool.query(
      `INSERT INTO idempotency_keys
         (account_id, namespace, key, resource_id, fingerprint, response_status, response_headers, response_body)
       VALUES ($1, $2, 'same-key', $3, 'f', 201, '{}', '{}')`,
      [
        accountId,
        namespace,
        resourceId,
      ],
    );
  }

  it('takes the same key once per namespace', async () => {
    const accountId = await insertAccount();

    await insertKey(
      accountId,
      'message',
    );

    await insertKey(
      accountId,
      'batch',
    );

    await expect(insertKey(
      accountId,
      'batch',
    )).rejects.toMatchObject({ constraint: 'idempotency_keys_pkey' });
  });

  it('refuses an unknown namespace and a resource id of 129 characters', async () => {
    const accountId = await insertAccount();

    await expect(insertKey(
      accountId,
      'order',
    )).rejects.toMatchObject({ constraint: 'idempotency_keys_namespace_check' });

    await expect(insertKey(
      accountId,
      'message',
      'r'.repeat(129),
    )).rejects.toMatchObject({ constraint: 'idempotency_keys_resource_id_check' });
  });

  it('files the keys stored without a namespace under message', async () => {
    const accountId = await insertAccount();

    await pool.query(
      `INSERT INTO idempotency_keys (account_id, key, fingerprint, response_status, response_headers, response_body)
       VALUES ($1, 'old', 'f', 201, '{}', '{}')`,
      [accountId],
    );

    const { rows } = await pool.query<{ namespace: string }>(
      'SELECT namespace FROM idempotency_keys WHERE account_id = $1',
      [accountId],
    );

    expect(rows).toEqual([{ namespace: 'message' }]);
  });
});
