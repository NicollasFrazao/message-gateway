import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { testPool } from '../helpers.js';
import { integrationApp } from './setup.js';

const pool = testPool();
const subject = await integrationApp(pool);

const shortCache = await integrationApp(
  pool,
  { cacheTtlMs: 1000 },
);

afterAll(async () => {
  await subject.app.close();
  await shortCache.app.close();
  await pool.end();
});

describe('Bearer authentication against PostgreSQL', () => {
  it('lets a key created by the use case through', async () => {
    const created = await subject.newAccount('Auth Ltd');

    const response = await subject.client.inject({
      method: 'GET',
      url: '/v1/account',
      headers: { authorization: `Bearer ${created.apiKey}` },
    });

    expect(response.statusCode).toBe(200);
  });

  it.each([
    [
      'missing',
      undefined,
    ],
    [
      'malformed',
      'Bearer not-a-key',
    ],
    [
      'unknown',
      `Bearer mgw_${'Q'.repeat(43)}`,
    ],
  ])('answers 401 with WWW-Authenticate: Bearer and problem+json when the key is %s', async (
    _case,
    authorization,
  ) => {
    const response = await subject.client.inject({
      method: 'GET',
      url: '/v1/account',
      ...(authorization === undefined ? {} : { headers: { authorization } }),
    });

    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.json()).toMatchObject({ code: 'unauthenticated' });
  });

  it('keeps accepting a revoked key until the cache TTL passes, then answers 401', async () => {
    const created = await shortCache.newAccount('Revoked Ltd');
    const headers = { authorization: `Bearer ${created.apiKey}` };

    const before = await shortCache.client.inject({
      method: 'GET',
      url: '/v1/account',
      headers,
    });

    await shortCache.apiKeys.revoke(
      created.apiKeyId,
      new Date(),
    );

    const cached = await shortCache.client.inject({
      method: 'GET',
      url: '/v1/account',
      headers,
    });

    await sleep(1100);

    const after = await shortCache.client.inject({
      method: 'GET',
      url: '/v1/account',
      headers,
    });

    expect([
      before.statusCode,
      cached.statusCode,
      after.statusCode,
    ]).toEqual([
      200,
      200,
      401,
    ]);
  });
});
