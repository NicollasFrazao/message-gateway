import pg from 'pg';

const DEFAULT_POOL_SIZE = 10;

/**
 * What a repository runs its statements on: the pool, or the client of an open transaction.
 *
 * @remarks
 * A repository built on the pool runs each statement on its own; one built on a transaction's client
 * runs them in that transaction (see `PostgresSubmissionUnitOfWork`).
 */
export type Queryable = Pick<pg.ClientBase, 'query'>;

/** How long a checkout waits for a new connection before failing, so an unreachable database fails fast. */
const CONNECTION_TIMEOUT_MS = 5000;

/**
 * Creates the connection pool.
 *
 * @param connectionString - A `postgres://` URL.
 * @param max - The most connections the pool opens.
 */
export function createPool(
  connectionString: string,
  max = DEFAULT_POOL_SIZE,
): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
  });

  // An idle client losing its connection must not crash the process; the
  // pool discards it and the next checkout opens a new one.
  pool.on(
    'error',
    (error) => {
      console.error(
        'idle database client error',
        error,
      );
    },
  );

  return pool;
}

/**
 * Resolves when the database answers a trivial query, and rejects otherwise.
 *
 * @throws whatever `pg` throws when the database cannot be reached.
 */
export async function pingDatabase(pool: pg.Pool): Promise<void> {
  await pool.query('SELECT 1');
}
