import { describe, expect, it } from 'vitest';
import { ACCOUNT_ID, AUTHORIZED, GOOD_KEY, testApp } from '../../support/http.js';

describe('Bearer authentication', () => {
  it('lets a valid key through to its account', async () => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/v1/account',
      headers: AUTHORIZED,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: ACCOUNT_ID });
  });

  it('reads the scheme in any case and with extra spaces', async () => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/v1/account',
      headers: { authorization: `bearer   ${GOOD_KEY}` },
    });

    expect(response.statusCode).toBe(200);
  });

  it.each([
    [
      'missing',
      undefined,
    ],
    [
      'of another scheme',
      `Basic ${GOOD_KEY}`,
    ],
    [
      'without a token',
      'Bearer',
    ],
    [
      'with two tokens',
      `Bearer ${GOOD_KEY} extra`,
    ],
    [
      'unknown',
      `Bearer mgw_${'U'.repeat(43)}`,
    ],
  ])('answers 401 with WWW-Authenticate: Bearer when the key is %s', async (
    _case,
    authorization,
  ) => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/v1/account',
      ...(authorization === undefined ? {} : { headers: { authorization } }),
    });

    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);

    expect(response.json()).toMatchObject({
      status: 401,
      code: 'unauthenticated',
      title: 'Unauthorized',
    });
  });

  it('does not ask for a key on the OpenAPI document or the health routes', async () => {
    const app = testApp();

    for (const url of [
      '/v1/openapi.json',
      '/health/live',
      '/health/ready',
    ]) {
      const response = await app.inject({
        method: 'GET',
        url,
      });

      expect(response.statusCode).toBe(200);
    }
  });

  it('answers an unknown path under /v1/ with 404, not 401', async () => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/v1/nothing-here',
    });

    expect(response.statusCode).toBe(404);
  });

  it('answers 500 when the authenticator fails unexpectedly', async () => {
    const response = await testApp({ authenticate: () => Promise.reject(new Error('database is down')) }).inject({
      method: 'GET',
      url: '/v1/account',
      headers: AUTHORIZED,
    });

    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('database');
  });
});

describe('GET /v1/account', () => {
  it('answers in snake_case', async () => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/v1/account',
      headers: AUTHORIZED,
    });

    expect(response.json()).toEqual({
      id: ACCOUNT_ID,
      name: 'Unit Ltd',
      rate_limit_per_second: 3,
      burst: 6,
    });
  });
});
