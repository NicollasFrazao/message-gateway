import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type DatabaseProbe } from '../../src/http/app.js';

const apps: ReturnType<typeof buildApp>[] = [];

/** An app whose database probe is `probe`, closed after the test. */
function appWith(probe: DatabaseProbe): ReturnType<typeof buildApp> {
  const app = buildApp({ probeDatabase: probe });

  apps.push(app);

  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('GET /health', () => {
  it('answers 200 when the database answers', async () => {
    const response = await appWith(() => Promise.resolve()).inject({
      method: 'GET',
      url: '/health',
    });

    expect(response.statusCode).toBe(200);

    expect(response.json()).toEqual({
      status: 'ok',
      database: 'up',
    });
  });

  it('answers 503 when the database does not, without leaking the error', async () => {
    const response = await appWith(() => Promise.reject(new Error('password authentication failed for user "gateway"'))).inject({
      method: 'GET',
      url: '/health',
    });

    expect(response.statusCode).toBe(503);

    expect(response.json()).toEqual({
      status: 'unavailable',
      database: 'down',
    });

    expect(response.body).not.toContain('password');
  });

  it('asks the database on every request', async () => {
    let calls = 0;

    const app = appWith(() => {
      calls += 1;

      return calls === 1 ? Promise.resolve() : Promise.reject(new Error('connection lost'));
    });

    const first = await app.inject({
      method: 'GET',
      url: '/health',
    });

    const second = await app.inject({
      method: 'GET',
      url: '/health',
    });

    expect([
      first.statusCode,
      second.statusCode,
    ]).toEqual([
      200,
      503,
    ]);
  });
});
