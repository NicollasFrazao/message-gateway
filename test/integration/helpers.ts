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
  const name = `scratch_${randomUUID().replaceAll(
    '-',
    '',
  )}`;

  await admin.query(`CREATE DATABASE "${name}"`);

  const pool = createPool(
    urlForDatabase(name),
    5,
  );

  try {
    return await work(pool);
  } finally {
    await pool.end();
    await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  }
}
