import { describe, it } from 'vitest';
import { breakerStoreContract } from '../contract/breaker-store.contract.js';
import { InMemoryBreakerStore } from '../support/in-memory-breaker-store.js';

describe('BreakerStore in memory', () => {
  it.each(breakerStoreContract)('$name', async ({ check }) => {
    await check({ createStore: (settings) => new InMemoryBreakerStore(settings) });
  });
});
