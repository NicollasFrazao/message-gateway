import pg from 'pg';
import type { TestProject } from 'vitest/node';
import { loadConfig } from '../../src/config.js';
import { createPool } from '../../src/infrastructure/database.js';
import { migrate } from '../../src/infrastructure/migrate.js';
import { createRedis } from '../../src/infrastructure/redis.js';

/**
 * The Redis database index the suite owns: it is flushed at every run, so it must hold nothing else.
 * Development data lives in database 0.
 */
const TEST_REDIS_DATABASE = 15;

declare module 'vitest' {
  /** Values the global setup hands to every test file through `inject`. */
  export interface ProvidedContext {
    databaseUrl: string;
    /** `REDIS_URL` with the dedicated test database selected, in the same form. */
    redisUrl: string;
    /**
     * `PGBOUNCER_URL` with the test database's name, or an empty string when it is unset and the
     * PgBouncer suite is skipped.
     */
    pgbouncerUrl: string;
  }
}

/**
 * Recreates and migrates a dedicated `<name>_test` database next to the
 * one in DATABASE_URL: every run starts from an empty schema, and the
 * suite never touches development data.
 */
export default async function setup(project: TestProject): Promise<void> {
  const baseUrl = new URL(process.env.DATABASE_URL ?? 'postgres://gateway:gateway@localhost:5432/gateway');
  const testUrl = new URL(baseUrl);

  testUrl.pathname = `${baseUrl.pathname.replace(
    /^\//,
    '',
  )}_test`;

  const testDatabase = testUrl.pathname.slice(1);

  const admin = new pg.Client({ connectionString: baseUrl.toString() });
  await admin.connect();

  try {
    await admin.query(`DROP DATABASE IF EXISTS "${testDatabase}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${testDatabase}"`);
  } finally {
    await admin.end();
  }

  const pool = createPool(
    testUrl.toString(),
    1,
  );

  try {
    await migrate(pool);
  } finally {
    await pool.end();
  }

  project.provide(
    'databaseUrl',
    testUrl.toString(),
  );

  project.provide(
    'redisUrl',
    await prepareRedis(),
  );

  project.provide(
    'pgbouncerUrl',
    pgbouncerUrlFor(testDatabase),
  );
}

/**
 * The PgBouncer in PGBOUNCER_URL, pointed at `database`, or an empty string when PGBOUNCER_URL is
 * unset.
 */
function pgbouncerUrlFor(database: string): string {
  const configured = process.env.PGBOUNCER_URL;

  if (
    configured === undefined
    || configured === ''
  ) {
    return '';
  }

  const url = new URL(configured);

  url.pathname = `/${database}`;

  return url.toString();
}

/**
 * Selects the dedicated test database on the Redis in REDIS_URL and empties it, so every run starts
 * with no bucket, and gives its URL.
 */
async function prepareRedis(): Promise<string> {
  const url = new URL(process.env.REDIS_URL ?? 'redis://localhost:6379');

  if (url.protocol === 'unix:') {
    url.searchParams.set(
      'db',
      String(TEST_REDIS_DATABASE),
    );
  } else {
    url.pathname = `/${TEST_REDIS_DATABASE}`;
  }

  const redisUrl = url.toString();
  const redis = createRedis(loadConfig({ REDIS_URL: redisUrl }).redis);

  try {
    await redis.flushdb();
  } finally {
    await redis.quit();
  }

  return redisUrl;
}
