import type pg from 'pg';

/**
 * Rolls the transaction back, and destroys the client instead of returning it to the pool when even
 * that fails, as a client in an unknown state must not serve another request.
 */
async function rollBack(client: pg.PoolClient): Promise<void> {
  try {
    await client.query('ROLLBACK');
    client.release();
  } catch (error) {
    client.release(error instanceof Error ? error : true);
  }
}

/**
 * Runs `work` in a READ COMMITTED transaction on a client of the pool, and commits it.
 *
 * @remarks
 * Every unit of work runs its transaction here, so each one begins, commits, rolls back and returns its
 * client the same way.
 *
 * @param pool - Where the client is checked out from.
 * @param work - What runs in the transaction, on its client.
 *
 * @throws Whatever `work` throws, after rolling the transaction back, or whatever the store throws on commit.
 */
export async function runInTransaction<Result>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<Result>,
): Promise<Result> {
  const client = await pool.connect();
  let result: Result;

  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    result = await work(client);
    await client.query('COMMIT');
  } catch (error) {
    await rollBack(client);

    throw error;
  }

  client.release();

  return result;
}
