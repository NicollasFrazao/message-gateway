import { describe, it } from 'vitest';
import { providerIdempotencyStoreContract } from '../contract/provider-idempotency-store.contract.js';
import { InMemoryProviderIdempotencyStore } from '../../src/infrastructure/in-memory-provider-idempotency-store.js';

describe('ProviderIdempotencyStore in memory', () => {
  it.each(providerIdempotencyStoreContract)('$name', async ({ check }) => {
    await check({ store: new InMemoryProviderIdempotencyStore() });
  });
});
