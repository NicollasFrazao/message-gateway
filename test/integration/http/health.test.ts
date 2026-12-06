import { afterAll, describe, expect, it } from 'vitest';
import { createPool } from '../../../src/infrastructure/database.js';
import { testPool, urlForDatabase } from '../helpers.js';
import { integrationApp } from './setup.js';

const pool = testPool();

const unreachable = createPool(
  urlForDatabase('no_such_database'),
  1,
);

const subject = await integrationApp(pool);
const withoutDatabase = await integrationApp(unreachable);

afterAll(async () => {
  await subject.app.close();
  await withoutDatabase.app.close();
  await pool.end();
  await unreachable.end();
});

describe('health against PostgreSQL', () => {
  it('/health/ready answers 200 when the database answers', async () => {
    const response = await subject.client.inject({
      method: 'GET',
      url: '/health/ready',
    });

    expect(response.statusCode).toBe(200);

    expect(response.json()).toEqual({
      status: 'ok',
      checks: { database: 'up' },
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
      checks: { database: 'down' },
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
