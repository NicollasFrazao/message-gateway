import { expect } from 'vitest';
import type { QueueStats } from '../../src/application/ports.js';
import type { ContractCase } from './contract-case.js';

/** What the contract needs from each adapter's test file. */
export interface QueueStatsFixture {
  /** Stats over an outbox that starts empty. */
  stats: QueueStats;
  /**
   * Adds an outbox row that became due `secondsAgo` seconds before the store's now; a negative value
   * is a row due in the future.
   */
  addEntry: (secondsAgo: number) => Promise<void>;
  /** Moves the clock the snapshot cache is measured on, and nothing else. */
  advanceCache: (milliseconds: number) => void;
}

/** The behaviour every {@link QueueStats} shares; each adapter's test file runs every case. */
export const queueStatsContract: readonly ContractCase<QueueStatsFixture>[] = [
  {
    name: 'an empty outbox has nothing pending, aged 0',
    check: async ({ stats }) => {
      expect(await stats.snapshot()).toEqual({
        pending: 0,
        oldestPendingAgeSeconds: 0,
      });
    },
  },
  {
    name: 'counts the due rows and ages the oldest of them',
    check: async ({
      stats,
      addEntry,
    }) => {
      await addEntry(30);
      await addEntry(90);
      await addEntry(0);

      const snapshot = await stats.snapshot();

      expect(snapshot.pending).toBe(3);
      expect(snapshot.oldestPendingAgeSeconds).toBeCloseTo(90);
    },
  },
  {
    name: 'leaves out the rows due in the future',
    check: async ({
      stats,
      addEntry,
    }) => {
      await addEntry(-60);
      await addEntry(-3600);
      await addEntry(15);

      const snapshot = await stats.snapshot();

      expect(snapshot.pending).toBe(1);
      expect(snapshot.oldestPendingAgeSeconds).toBeCloseTo(15);
    },
  },
  {
    name: 'reuses a snapshot within about a second, and takes a fresh one after',
    check: async ({
      stats,
      addEntry,
      advanceCache,
    }) => {
      await addEntry(10);

      const first = await stats.snapshot();

      await addEntry(20);
      advanceCache(900);

      const cached = await stats.snapshot();

      advanceCache(100);

      const fresh = await stats.snapshot();

      expect(first.pending).toBe(1);
      expect(cached).toEqual(first);
      expect(fresh.pending).toBe(2);
    },
  },
];
