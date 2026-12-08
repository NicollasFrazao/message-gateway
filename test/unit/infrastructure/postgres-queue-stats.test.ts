import { describe, expect, it, vi } from 'vitest';
import type { Queryable } from '../../../src/infrastructure/database.js';
import { PostgresQueueStats } from '../../../src/infrastructure/postgres-queue-stats.js';
import { FakeClock } from '../../support/fakes.js';

/** A pool whose `query` the test scripts, without a database. */
function scriptedPool(query: ReturnType<typeof vi.fn>): Queryable {
  return { query } as unknown as Queryable;
}

const ROW = {
  rows: [
    {
      pending: 4,
      oldest_pending_age_seconds: 12.5,
    },
  ],
};

describe('PostgresQueueStats', () => {
  it('shares one query between the requests that ask while it is in flight', async () => {
    const query = vi.fn().mockResolvedValue(ROW);

    const stats = new PostgresQueueStats(
      scriptedPool(query),
      new FakeClock(),
    );

    const snapshots = await Promise.all([
      stats.snapshot(),
      stats.snapshot(),
      stats.snapshot(),
    ]);

    expect(query).toHaveBeenCalledTimes(1);

    expect(snapshots).toEqual(Array.from(
      { length: 3 },
      () => ({
        pending: 4,
        oldestPendingAgeSeconds: 12.5,
      }),
    ));
  });

  it('forgets a query that failed, so the next request asks again within the second', async () => {
    const query = vi.fn()
      .mockRejectedValueOnce(new Error('connection terminated'))
      .mockResolvedValueOnce(ROW);

    const stats = new PostgresQueueStats(
      scriptedPool(query),
      new FakeClock(),
    );

    await expect(stats.snapshot()).rejects.toThrow('connection terminated');

    expect(await stats.snapshot()).toEqual({
      pending: 4,
      oldestPendingAgeSeconds: 12.5,
    });

    expect(query).toHaveBeenCalledTimes(2);
  });

  it('reads an answer without a row as an empty outbox', async () => {
    const stats = new PostgresQueueStats(
      scriptedPool(vi.fn().mockResolvedValue({ rows: [] })),
      new FakeClock(),
    );

    expect(await stats.snapshot()).toEqual({
      pending: 0,
      oldestPendingAgeSeconds: 0,
    });
  });
});
