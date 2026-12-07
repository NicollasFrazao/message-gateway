import { describe, expect, it } from 'vitest';
import { testApp } from '../../support/http.js';

describe('GET /health/live', () => {
  it('answers 200 even when every dependency is down', async () => {
    const response = await testApp({ probes: { database: () => Promise.reject(new Error('down')) } }).inject({
      method: 'GET',
      url: '/health/live',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });
});

describe('GET /health/ready', () => {
  it('answers 200 when every probe answers', async () => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/health/ready',
    });

    expect(response.statusCode).toBe(200);

    expect(response.json()).toEqual({
      status: 'ok',
      checks: { database: 'up' },
    });
  });

  it('answers 503 when one probe fails, naming which, without leaking the error', async () => {
    const response = await testApp({
      probes: {
        database: () => Promise.reject(new Error('password authentication failed for user "gateway"')),
        cache: () => Promise.resolve(),
      },
    }).inject({
      method: 'GET',
      url: '/health/ready',
    });

    expect(response.statusCode).toBe(503);

    expect(response.json()).toEqual({
      status: 'unavailable',
      checks: {
        database: 'down',
        cache: 'up',
      },
    });

    expect(response.body).not.toContain('password');
  });

  it('asks the probes on every request', async () => {
    let calls = 0;

    const app = testApp({
      probes: {
        database: () => {
          calls += 1;

          return calls === 1 ? Promise.resolve() : Promise.reject(new Error('connection lost'));
        },
      },
    });

    const first = await app.inject({
      method: 'GET',
      url: '/health/ready',
    });

    const second = await app.inject({
      method: 'GET',
      url: '/health/ready',
    });

    expect([
      first.statusCode,
      second.statusCode,
    ]).toEqual([
      200,
      503,
    ]);
  });

  it('no longer answers on the old /health', async () => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/health',
    });

    expect(response.statusCode).toBe(404);
  });
});
