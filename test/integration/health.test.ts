import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/http/app.js';
import { createPool, pingDatabase } from '../../src/infrastructure/database.js';
import { testPool, urlForDatabase } from './helpers.js';

const pool = testPool();

const unreachable = createPool(
  urlForDatabase('no_such_database'),
  1,
);

const app = buildApp({ probeDatabase: () => pingDatabase(pool) });
const appWithoutDatabase = buildApp({ probeDatabase: () => pingDatabase(unreachable) });

afterAll(async () => {
  await app.close();
  await appWithoutDatabase.close();
  await pool.end();
  await unreachable.end();
});

describe('GET /health against PostgreSQL', () => {
  it('answers 200 when the database answers', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/health',
    });

    expect(response.statusCode).toBe(200);

    expect(response.json()).toEqual({
      status: 'ok',
      database: 'up',
    });
  });

  it('answers 503 when the database cannot be reached', async () => {
    const response = await appWithoutDatabase.inject({
      method: 'GET',
      url: '/health',
    });

    expect(response.statusCode).toBe(503);

    expect(response.json()).toEqual({
      status: 'unavailable',
      database: 'down',
    });
  });
});
