import { afterAll, describe, it } from 'vitest';
import { PostgresProviderIdempotencyStore } from '../../src/infrastructure/postgres-provider-idempotency-store.js';
import { providerIdempotencyStoreContract } from '../contract/provider-idempotency-store.contract.js';
import { testPool } from './helpers.js';

const pool = testPool();

afterAll(async () => {
  await pool.end();
});

describe('ProviderIdempotencyStore in PostgreSQL', () => {
  it.each(providerIdempotencyStoreContract)('$name', async ({ check }) => {
    await check({ store: new PostgresProviderIdempotencyStore(pool) });
  });
});
