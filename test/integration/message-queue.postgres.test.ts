import { afterAll, describe, it } from 'vitest';
import { createPool } from '../../src/infrastructure/database.js';
import { migrate } from '../../src/infrastructure/migrate.js';
import { messageQueueContract } from '../contract/message-queue.contract.js';
import { createScratchDatabase, testPool } from './helpers.js';
import { postgresQueueFixture } from './message-queue-fixture.js';

// Each case runs on a database of its own, so the consumers see only the rows the case added, and
// on a pool large enough that four consumers claim and acknowledge at the same time.
const POOL_SIZE = 10;

const admin = testPool();

afterAll(async () => {
  await admin.end();
});

describe('MessageQueue in PostgreSQL', () => {
  it.each(messageQueueContract)('$name', async ({ check }) => {
    const scratch = await createScratchDatabase(admin);

    const pool = createPool(
      scratch.url,
      POOL_SIZE,
    );

    try {
      await migrate(pool);
      await check(await postgresQueueFixture(pool));
    } finally {
      await pool.end();
      await scratch.drop();
    }
  });
});
