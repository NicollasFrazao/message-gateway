import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { createPool } from '../../../src/infrastructure/database.js';
import { createRedis } from '../../../src/infrastructure/redis.js';
import { testPool, urlForDatabase } from '../helpers.js';
import { integrationApp } from './setup.js';

const pool = testPool();

const unreachable = createPool(
  urlForDatabase('no_such_database'),
  1,
);

const deadRedis = createRedis({
  path: `/nonexistent/${randomUUID()}.sock`,
  db: 0,
});

const subject = await integrationApp(pool);
const withoutDatabase = await integrationApp(unreachable);

const withoutRedis = await integrationApp(
  pool,
  { redis: deadRedis },
);

afterAll(async () => {
  await subject.app.close();
  await withoutDatabase.app.close();
  await withoutRedis.app.close();
  await pool.end();
  await unreachable.end();
  deadRedis.disconnect();
});

describe('health against PostgreSQL and Redis', () => {
  it('/health/ready answers 200 when the database and Redis answer', async () => {
    const response = await subject.client.inject({
      method: 'GET',
      url: '/health/ready',
    });

    expect(response.statusCode).toBe(200);

    expect(response.json()).toEqual({
      status: 'ok',
      checks: {
        database: 'up',
        redis: 'up',
      },
    });
  });

  it('/health/ready answers 503 when the database does not exist', async () => {
    const response = await withoutDatabase.client.inject({
      method: 'GET',
      url: '/health/ready',
    });

    expect(response.statusCode).toBe(503);

    expect(response.json()).toEqual({
      status: 'unavailable',
      checks: {
        database: 'down',
        redis: 'up',
      },
    });
  });

  it('/health/ready answers 503 when Redis is on a dead socket', async () => {
    const response = await withoutRedis.client.inject({
      method: 'GET',
      url: '/health/ready',
    });

    expect(response.statusCode).toBe(503);

    expect(response.json()).toEqual({
      status: 'unavailable',
      checks: {
        database: 'up',
        redis: 'down',
      },
    });
  });

  it('/health/live answers 200 even without the database', async () => {
    const response = await withoutDatabase.client.inject({
      method: 'GET',
      url: '/health/live',
    });

    expect(response.statusCode).toBe(200);
  });
});
