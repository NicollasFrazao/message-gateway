import type pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import type { DeliveryVerdict } from '../../src/application/ports.js';
import type { Queryable } from '../../src/infrastructure/database.js';
import { createPool } from '../../src/infrastructure/database.js';
import { migrate } from '../../src/infrastructure/migrate.js';
import { PostgresMessageQueue } from '../../src/infrastructure/postgres-message-queue.js';
import { messageQueueContract, QUEUE_TIMING } from '../contract/message-queue.contract.js';
import { createScratchDatabase, testPool } from './helpers.js';
import { postgresQueueFixture } from './message-queue-fixture.js';

// Each case runs on a database of its own, so the consumers see only the rows the case added, and
// on a pool large enough that four consumers claim and acknowledge at the same time.
const POOL_SIZE = 10;

const admin = testPool();

afterAll(async () => {
  await admin.end();
});

/** Runs `check` on a migrated database of its own, dropped afterwards. */
async function withDatabase(check: (pool: pg.Pool) => Promise<void>): Promise<void> {
  const scratch = await createScratchDatabase(admin);

  const pool = createPool(
    scratch.url,
    POOL_SIZE,
  );

  try {
    await migrate(pool);
    await check(pool);
  } finally {
    await pool.end();
    await scratch.drop();
  }
}

/** The verdicts a batch of `count` cycles through, so a large batch mixes all three kinds. */
function mixedVerdicts(
  count: number,
  retryAt: Date,
): DeliveryVerdict[] {
  const kinds: DeliveryVerdict[] = [
    { kind: 'ack' },
    {
      kind: 'retry_later',
      at: retryAt,
    },
    { kind: 'release' },
  ];

  return Array.from(
    { length: count },
    (
      _ignored,
      index,
    ) => kinds[index % kinds.length] ?? { kind: 'ack' },
  );
}

describe('MessageQueue in PostgreSQL', () => {
  it.each(messageQueueContract)('$name', async ({ check }) => {
    await withDatabase(async (pool) => {
      await check(await postgresQueueFixture(pool));
    });
  });

  it.each([
    1,
    50,
  ])('settles a batch of %i rows with at most one DELETE and one UPDATE on outbox', async (count) => {
    await withDatabase(async (pool) => {
      const fixture = await postgresQueueFixture(pool);

      await fixture.addDue(count);

      const statements: string[] = [];

      const recording: Queryable = {
        // The queue passes every statement as text with its values.
        query: (async (
          text: string,
          values?: unknown[],
        ) => {
          statements.push(text);

          return pool.query(
            text,
            values,
          );
        }) as Queryable['query'],
      };

      const queue = new PostgresMessageQueue(
        recording,
        {
          ...QUEUE_TIMING,
          clock: fixture.clock,
          timer: fixture.timer,
        },
      );

      const controller = new AbortController();
      const batchSizes: number[] = [];
      const retryAt = new Date(fixture.clock.now().getTime() + 60_000);

      const summary = await queue.consume(
        (deliveries) => {
          batchSizes.push(deliveries.length);
          controller.abort();

          return Promise.resolve(mixedVerdicts(
            deliveries.length,
            retryAt,
          ));
        },
        {
          concurrency: count,
          signal: controller.signal,
          shutdownDeadlineMs: 10_000,
        },
      );

      const deletes = statements.filter((text) => /^\s*DELETE FROM outbox\b/u.test(text));
      const updates = statements.filter((text) => /^\s*UPDATE outbox\b/u.test(text));

      const verdicts = mixedVerdicts(
        count,
        retryAt,
      );

      expect(batchSizes).toEqual([count]);

      expect(summary).toEqual({
        acked: verdicts.filter((verdict) => verdict.kind === 'ack').length,
        retried: verdicts.filter((verdict) => verdict.kind === 'retry_later').length,
        released: verdicts.filter((verdict) => verdict.kind === 'release').length,
        lostLeases: 0,
      });

      expect(deletes).toHaveLength(1);
      expect(updates).toHaveLength(count === 1 ? 0 : 1);
      expect(await fixture.rows()).toHaveLength(count - summary.acked);
    });
  });
});
