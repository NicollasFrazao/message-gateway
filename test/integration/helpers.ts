import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { inject } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createPool } from '../../src/infrastructure/database.js';
import { createRedis } from '../../src/infrastructure/redis.js';

/** A pool on the test database the global setup prepared. */
export function testPool(): pg.Pool {
  return createPool(
    inject('databaseUrl'),
    5,
  );
}

/**
 * A pool through the PgBouncer in `PGBOUNCER_URL`, on the test database or on `database`; only
 * meaningful when `inject('pgbouncerUrl')` is not empty.
 *
 * @param size - The most connections the pool opens.
 * @param database - Another database of the same server, such as a scratch one.
 */
export function pgbouncerPool(
  size: number,
  database?: string,
): pg.Pool {
  const url = new URL(inject('pgbouncerUrl'));

  if (database !== undefined) {
    url.pathname = `/${database}`;
  }

  return createPool(
    url.toString(),
    size,
  );
}

/** A new client on the Redis test database the global setup emptied; the caller quits it. */
export function testRedis(): Redis {
  return createRedis(loadConfig({ REDIS_URL: inject('redisUrl') }).redis);
}

/** The test database's URL with another database name on the same server. */
export function urlForDatabase(name: string): string {
  const url = new URL(inject('databaseUrl'));

  url.pathname = `/${name}`;

  return url.toString();
}

/** A new, empty database on the test server, for a file that keeps it across several tests. */
export interface ScratchDatabase {
  /** The URL to open pools on it with. */
  readonly url: string;
  /** Drops the database, closing whatever connections are still open on it. */
  drop(): Promise<void>;
}

/**
 * Creates a new, empty database next to the test one; the caller drops it.
 *
 * @param admin - A pool on the test database, used to create and drop the scratch one.
 */
export async function createScratchDatabase(admin: pg.Pool): Promise<ScratchDatabase> {
  const name = `scratch_${randomUUID().replaceAll(
    '-',
    '',
  )}`;

  await admin.query(`CREATE DATABASE "${name}"`);

  return {
    url: urlForDatabase(name),
    drop: async () => {
      await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    },
  };
}

/**
 * Runs `work` on a pool over a new, empty database, and drops it afterwards.
 *
 * @param admin - A pool on the test database, used to create and drop the scratch one.
 * @param work - What to do with the scratch database.
 */
export async function withScratchDatabase<T>(
  admin: pg.Pool,
  work: (pool: pg.Pool) => Promise<T>,
): Promise<T> {
  const scratch = await createScratchDatabase(admin);

  const pool = createPool(
    scratch.url,
    5,
  );

  try {
    return await work(pool);
  } finally {
    await pool.end();
    await scratch.drop();
  }
}
