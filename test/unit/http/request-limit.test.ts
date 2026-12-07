import { describe, expect, it } from 'vitest';
import { ApplicationError } from '../../../src/application/errors.js';
import { AUTHORIZED, GOOD_KEY, testApp } from '../../support/http.js';

const OTHER_KEY = `mgw_${'O'.repeat(43)}`;

const SMS = {
  channel: 'sms',
  recipient: '+55 11 98765-4321',
  content: { text: 'Your code is 1234' },
};

/** An app that lets each caller make two requests a minute, with two accounts. */
function limitedApp() {
  return testApp({
    requestLimit: {
      max: 2,
      windowSeconds: 60,
    },
    authenticate: (key) => {
      if (
        key === GOOD_KEY
        || key === OTHER_KEY
      ) {
        return Promise.resolve(key === GOOD_KEY ? 'acct_unit' : 'acct_other');
      }

      return Promise.reject(new ApplicationError(
        'unauthenticated',
        'a valid API key is required',
      ));
    },
  });
}

describe('the request limit', () => {
  it('refuses a submission past the limit with a 429 problem and Retry-After', async () => {
    const app = limitedApp();

    const submit = async (key: string) => app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': key,
      },
      payload: SMS,
    });

    expect((await submit('k-1')).statusCode).toBe(201);
    expect((await submit('k-2')).statusCode).toBe(201);

    const refused = await submit('k-3');

    expect(refused.statusCode).toBe(429);
    expect(refused.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(refused.headers['retry-after']).toBe('60');
    expect(refused.headers['x-ratelimit-limit']).toBeUndefined();

    expect(refused.json()).toMatchObject({
      status: 429,
      code: 'rate_limited',
      type: 'urn:message-gateway:problem:rate_limited',
    });
  });

  it('counts each account on its own', async () => {
    const app = limitedApp();

    const get = async (key: string) => app.inject({
      method: 'GET',
      url: '/v1/account',
      headers: { authorization: `Bearer ${key}` },
    });

    await get(GOOD_KEY);
    await get(GOOD_KEY);

    expect((await get(GOOD_KEY)).statusCode).toBe(429);
    expect((await get(OTHER_KEY)).statusCode).toBe(200);
  });

  it('counts a request without an account against its address', async () => {
    const app = limitedApp();

    await app.inject({
      method: 'GET',
      url: '/health/live',
    });

    await app.inject({
      method: 'GET',
      url: '/health/live',
    });

    expect((await app.inject({
      method: 'GET',
      url: '/health/live',
    })).statusCode).toBe(429);
  });
});
