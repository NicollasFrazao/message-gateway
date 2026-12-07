import { afterAll, describe, expect, it } from 'vitest';
import { createAccount } from '../../src/application/create-account.js';
import { cryptoKeyGenerator, uuidIdGenerator } from '../../src/infrastructure/crypto-key-generator.js';
import { PostgresAccountRepository } from '../../src/infrastructure/postgres-account-repository.js';
import { PostgresApiKeyRepository } from '../../src/infrastructure/postgres-api-key-repository.js';
import { systemClock } from '../../src/infrastructure/system-clock.js';
import { testPool } from './helpers.js';

const pool = testPool();

afterAll(async () => {
  await pool.end();
});

describe('createAccount against PostgreSQL', () => {
  it('stores the account and only the SHA-256 of its key, never the key', async () => {
    const created = await createAccount(
      {
        accounts: new PostgresAccountRepository(pool),
        apiKeys: new PostgresApiKeyRepository(pool),
        clock: systemClock,
        ids: uuidIdGenerator,
        keys: cryptoKeyGenerator,
      },
      { name: 'Stored Ltd' },
    );

    const { rows: [account] } = await pool.query<Record<string, unknown>>(
      'SELECT * FROM accounts WHERE id = $1',
      [created.account.id],
    );

    const { rows: keys } = await pool.query<Record<string, unknown>>(
      'SELECT * FROM api_keys WHERE account_id = $1',
      [created.account.id],
    );

    expect(account).toMatchObject({
      name: 'Stored Ltd',
      rate_limit_per_sec: 10,
      burst: 20,
    });

    expect(keys).toHaveLength(1);

    const { rows: [hashCheck] } = await pool.query<{ matches: boolean }>(
      "SELECT key_hash = sha256(convert_to($2, 'UTF8')) AS matches FROM api_keys WHERE account_id = $1",
      [
        created.account.id,
        created.apiKey,
      ],
    );

    expect(hashCheck?.matches).toBe(true);

    expect(keys[0]?.key_prefix).toBe(created.apiKey.slice(
      0,
      12,
    ));

    const { rows: [everything] } = await pool.query<{ dump: string }>(
      "SELECT string_agg(row_to_json(k)::text || encode(k.key_hash, 'escape'), '') AS dump FROM api_keys k WHERE account_id = $1",
      [created.account.id],
    );

    expect(everything?.dump).not.toContain(created.apiKey);
    expect(everything?.dump).not.toContain(created.apiKey.slice(12));
  });
});
