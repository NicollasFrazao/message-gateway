import { describe, expect, it, vi } from 'vitest';
import type { Queryable } from '../../../src/infrastructure/database.js';
import { PostgresProviderIdempotencyStore } from '../../../src/infrastructure/postgres-provider-idempotency-store.js';

/** A pool whose `query` the test scripts, without a database. */
function scriptedPool(query: ReturnType<typeof vi.fn>): Queryable {
  return { query } as unknown as Queryable;
}

const KEY = {
  provider: 'ses',
  idempotencyKey: 'msg-1:1',
};

const WINDOW = {
  now: new Date('2026-12-18T10:00:00.000Z'),
  leaseMs: 30_000,
};

describe('PostgresProviderIdempotencyStore', () => {
  it('claims again when the key it lost was released before it could read it', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ claimed_at: WINDOW.now }] });

    const store = new PostgresProviderIdempotencyStore(scriptedPool(query));

    expect(await store.claim(
      KEY,
      WINDOW,
    )).toEqual({
      kind: 'claimed',
      claimedAt: WINDOW.now,
    });

    expect(query).toHaveBeenCalledTimes(3);
  });

  it('gives up after three rounds in which the key was released under it each time', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const store = new PostgresProviderIdempotencyStore(scriptedPool(query));

    await expect(store.claim(
      KEY,
      WINDOW,
    )).rejects.toThrow('the provider idempotency key ses/msg-1:1 was released under every claim');

    expect(query).toHaveBeenCalledTimes(6);
  });
});
