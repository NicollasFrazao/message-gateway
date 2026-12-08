import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { InProcessMetrics } from '../../../src/infrastructure/in-process-metrics.js';
import { createRedis } from '../../../src/infrastructure/redis.js';
import { RedisRateLimiter } from '../../../src/infrastructure/redis-rate-limiter.js';
import { testPool, testRedis } from '../helpers.js';
import { integrationApp, type IntegrationApp } from './setup.js';

const pool = testPool();
const redis = testRedis();

/** Two replicas of the API over the same database and the same Redis. */
const first = await integrationApp(
  pool,
  { redis },
);

const second = await integrationApp(
  pool,
  { redis },
);

/** A Redis client on a socket nobody listens on, as when Redis is down. */
const deadRedis = createRedis({
  path: `/nonexistent/${randomUUID()}.sock`,
  db: 0,
});

const metrics = new InProcessMetrics();
const logged: Record<string, unknown>[] = [];

const failingOpen = await integrationApp(
  pool,
  {
    limiter: new RedisRateLimiter(deadRedis),
    metrics,
    logger: {
      level: 'warn',
      stream: {
        write: (line) => {
          logged.push(JSON.parse(line) as Record<string, unknown>);
        },
      },
    },
  },
);

const failingClosed = await integrationApp(
  pool,
  {
    limiter: new RedisRateLimiter(deadRedis),
    failClosed: true,
  },
);

afterAll(async () => {
  for (const subject of [
    first,
    second,
    failingOpen,
    failingClosed,
  ]) {
    await subject.app.close();
  }

  deadRedis.disconnect();
  await redis.quit();
  await pool.end();
});

/** `GET /v1/account` with `authorization`, through the conformance client of `subject`. */
async function readAccount(
  subject: IntegrationApp,
  authorization: string,
  remoteAddress = '127.0.0.1',
) {
  return subject.client.inject({
    method: 'GET',
    url: '/v1/account',
    headers: { authorization },
    remoteAddress,
  });
}

describe('rate limits against Redis', () => {
  it('exhausts an account\'s burst across two replicas, then answers 429 with Retry-After', async () => {
    const created = await first.newAccount(
      'Limited Ltd',
      {
        perSecond: 1,
        burst: 3,
      },
    );

    const authorization = `Bearer ${created.apiKey}`;

    const responses = [
      await readAccount(
        first,
        authorization,
      ),
      await readAccount(
        second,
        authorization,
      ),
      await readAccount(
        first,
        authorization,
      ),
      await readAccount(
        second,
        authorization,
      ),
    ];

    expect(responses.map((response) => response.statusCode)).toEqual([
      200,
      200,
      200,
      429,
    ]);

    expect(responses.map((response) => response.headers['ratelimit-policy'])).toEqual(Array.from(
      { length: 4 },
      () => '"default";q=3;w=1',
    ));

    expect(responses[0]?.headers.ratelimit).toMatch(/^"default";r=2;t=\d+$/);
    expect(responses[3]?.headers['retry-after']).toMatch(/^[1-9]\d*$/);
    expect(responses[3]?.json()).toMatchObject({ code: 'rate_limited' });
  });

  it('answers 429 to repeated invalid keys from one address before looking them up', async () => {
    const limited = await integrationApp(
      pool,
      {
        redis,
        ipPolicy: {
          perSecond: 1,
          burst: 3,
        },
      },
    );

    const lookups = vi.spyOn(
      limited.apiKeys,
      'findActiveByHash',
    );

    // An address of its own, so the generous IP policy of the other test files never shares its bucket.
    const address = '198.51.100.45';

    try {
      const statuses: number[] = [];

      for (let request = 0; request < 8; request += 1) {
        const response = await readAccount(
          limited,
          `Bearer mgw_${String(request).padStart(
            43,
            'V',
          )}`,
          address,
        );

        statuses.push(response.statusCode);
      }

      expect(statuses.slice(
        0,
        3,
      )).toEqual([
        401,
        401,
        401,
      ]);

      expect(statuses.slice(3)).toContain(429);
      expect(lookups.mock.calls.length).toBeLessThanOrEqual(3);
    } finally {
      await limited.app.close();
    }
  });

  it('lets requests through with a warning and a count while Redis is down', async () => {
    const created = await failingOpen.newAccount('Open Ltd');

    const response = await readAccount(
      failingOpen,
      `Bearer ${created.apiKey}`,
    );

    expect(response.statusCode).toBe(200);
    expect(response.headers.ratelimit).toBeUndefined();
    expect(metrics.count('rate_limiter_unavailable')).toBe(1);

    expect(logged.filter((line) => line.msg === 'rate limiter unavailable')).toEqual([expect.objectContaining({ level: 40 })]);
  });

  it('answers 503 with Retry-After while Redis is down when failing closed', async () => {
    const created = await failingClosed.newAccount('Closed Ltd');

    const response = await readAccount(
      failingClosed,
      `Bearer ${created.apiKey}`,
    );

    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('1');
    expect(response.json()).toMatchObject({ code: 'rate_limiter_unavailable' });
  });
});
