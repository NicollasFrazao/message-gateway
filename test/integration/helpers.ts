import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { inject } from 'vitest';
import type { WebhookDeliveryStatus, WebhookPayload } from '../../src/application/ports.js';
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

/** A statement sent through a {@link recording} pool or client, as it was sent. */
export interface Statement {
  readonly text: string;
  readonly values: readonly unknown[];
}

/** Something that runs statements: a pool, or a client checked out of it. */
interface QueryTarget {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<unknown>;
}

/**
 * Wraps `target`, a pool or a client, so that `observe` sees every `query` it receives before it runs;
 * a client it checks out with `connect` is wrapped too, so the statements of every transaction are
 * seen. When `observe` throws, the statement does not run and the query rejects with that error, as a
 * store that fails at that moment would.
 *
 * @param target - The pool or the client to wrap.
 * @param observe - Told about each statement, such as to record it or to fail it.
 */
export function recording<Target extends object>(
  target: Target,
  observe: (statement: Statement) => void,
): Target {
  return new Proxy(
    target,
    {
      get(
        object,
        property,
        receiver,
      ) {
        if (property === 'connect') {
          return async () => recording(
            await (object as unknown as pg.Pool).connect(),
            observe,
          );
        }

        if (property !== 'query') {
          return Reflect.get(
            object,
            property,
            receiver,
          ) as unknown;
        }

        return async (
          text: string,
          values: unknown[] = [],
        ) => {
          observe({
            text,
            values,
          });

          return (object as unknown as QueryTarget).query(
            text,
            values,
          );
        };
      },
    },
  );
}

/** A committed webhook delivery, as the scope contracts read it back. */
interface CommittedDeliveryRow {
  id: string;
  webhookId: string;
  eventId: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  payload: WebhookPayload;
}

/** Reads the committed webhook deliveries of a message with raw SQL, in id order, as no port reads them. */
export async function committedDeliveries(
  target: Pick<pg.Pool, 'query'>,
  messageId: string,
): Promise<CommittedDeliveryRow[]> {
  const { rows } = await target.query<CommittedDeliveryRow>(
    `SELECT id, webhook_id AS "webhookId", event_id AS "eventId", status, attempts, payload
       FROM webhook_deliveries
      WHERE message_id = $1
      ORDER BY id COLLATE "C"`,
    [messageId],
  );

  return rows;
}

/** Whether a recorded statement writes webhook deliveries. */
export function writesDeliveries(statement: Statement): boolean {
  return /^\s*INSERT INTO webhook_deliveries/u.test(statement.text);
}
