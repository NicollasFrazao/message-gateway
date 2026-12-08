import { describe, expect, it, vi } from 'vitest';
import { Authenticator } from '../../../src/application/authenticate.js';
import { RateLimiterUnavailableError } from '../../../src/application/errors.js';
import type { RateLimiter } from '../../../src/application/ports.js';
import { InProcessMetrics } from '../../../src/infrastructure/in-process-metrics.js';
import { FakeClock, predictableKeys } from '../../support/fakes.js';
import { AUTHORIZED, testApp } from '../../support/http.js';
import { InMemoryAccountRepository, InMemoryApiKeyRepository } from '../../support/in-memory-repositories.js';

/** A small account policy, so a test exhausts it in a few requests. */
const SMALL = {
  perSecond: 1,
  burst: 3,
};

/** A limiter whose store never answers. */
const unavailableLimiter: RateLimiter = { consume: () => Promise.reject(new RateLimiterUnavailableError(new Error('connection refused'))) };

/** A batch of `count` SMS, as `POST /v1/message-batches` takes it. */
function batchOf(count: number): { messages: Record<string, unknown>[] } {
  return {
    messages: Array.from(
      { length: count },
      (
        _item,
        index,
      ) => ({
        channel: 'sms',
        recipient: `+5511987654${String(index).padStart(
          3,
          '0',
        )}`,
        content: { text: 'hello' },
      }),
    ),
  };
}

/** The lines the app logged, parsed. */
function logLines(): {
  lines: Record<string, unknown>[];
  stream: { write: (line: string) => void };
} {
  const lines: Record<string, unknown>[] = [];

  return {
    lines,
    stream: {
      write: (line) => {
        lines.push(JSON.parse(line) as Record<string, unknown>);
      },
    },
  };
}

describe('the per-account rate limit', () => {
  it('tells where the account stands on every authenticated response, then answers 429 with Retry-After', async () => {
    const app = testApp({ accountRateLimit: SMALL });
    const statuses: number[] = [];

    for (let request = 0; request < 3; request += 1) {
      const response = await app.inject({
        method: 'GET',
        url: '/v1/account',
        headers: AUTHORIZED,
      });

      statuses.push(response.statusCode);
      expect(response.headers['ratelimit-policy']).toBe('"default";q=3;w=1');
      expect(response.headers.ratelimit).toBe(`"default";r=${2 - request};t=${request + 1}`);
    }

    const refused = await app.inject({
      method: 'GET',
      url: '/v1/account',
      headers: AUTHORIZED,
    });

    expect(statuses).toEqual([
      200,
      200,
      200,
    ]);

    expect(refused.statusCode).toBe(429);
    expect(refused.headers['retry-after']).toBe('1');
    expect(refused.headers.ratelimit).toBe('"default";r=0;t=3');
    expect(refused.headers['content-type']).toMatch(/^application\/problem\+json/);

    expect(refused.json()).toMatchObject({
      status: 429,
      code: 'rate_limited',
      title: 'Too Many Requests',
    });
  });

  it('sets the RateLimit headers on a 4xx too, and never on the public routes', async () => {
    const app = testApp();

    const notFound = await app.inject({
      method: 'GET',
      url: '/v1/messages/missing',
      headers: AUTHORIZED,
    });

    const invalid = await app.inject({
      method: 'POST',
      url: '/v1/test/strict',
      headers: AUTHORIZED,
      payload: { unknown: true },
    });

    const notJson = await app.inject({
      method: 'POST',
      url: '/v1/test/strict',
      headers: {
        ...AUTHORIZED,
        'content-type': 'application/json',
      },
      payload: '{not json',
    });

    expect([
      notFound.statusCode,
      invalid.statusCode,
      notJson.statusCode,
    ]).toEqual([
      404,
      422,
      400,
    ]);

    for (const response of [
      notFound,
      invalid,
      notJson,
    ]) {
      expect(response.headers.ratelimit).toBeDefined();
      expect(response.headers['ratelimit-policy']).toBeDefined();
    }

    for (const url of [
      '/v1/openapi.json',
      '/health/live',
      '/health/ready',
    ]) {
      const response = await app.inject({
        method: 'GET',
        url,
        headers: AUTHORIZED,
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers.ratelimit).toBeUndefined();
      expect(response.headers['ratelimit-policy']).toBeUndefined();
    }
  });

  it('does not set the RateLimit headers on a 401, which has no account', async () => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/v1/account',
    });

    expect(response.statusCode).toBe(401);
    expect(response.headers.ratelimit).toBeUndefined();
  });

  it('charges a batch one token per message', async () => {
    const response = await testApp({
      accountRateLimit: {
        perSecond: 1,
        burst: 10,
      },
    }).inject({
      method: 'POST',
      url: '/v1/message-batches',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'batch-1',
      },
      payload: batchOf(4),
    });

    expect(response.statusCode).toBe(201);
    expect(response.headers.ratelimit).toBe('"default";r=6;t=4');
  });

  it.each([
    [
      'messages is not an array',
      { messages: 'many' },
    ],
    [
      'messages is empty',
      { messages: [] },
    ],
    [
      'the body is not an object',
      [1],
    ],
  ])('charges 1 token when %s', async (
    _case,
    payload,
  ) => {
    const response = await testApp({
      accountRateLimit: {
        perSecond: 1,
        burst: 10,
      },
    }).inject({
      method: 'POST',
      url: '/v1/message-batches',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'batch-1',
      },
      payload,
    });

    expect(response.statusCode).toBe(422);
    expect(response.headers.ratelimit).toBe('"default";r=9;t=1');
  });

  it('charges at most the largest batch for a batch above it', async () => {
    const response = await testApp({
      accountRateLimit: {
        perSecond: 1,
        burst: 1500,
      },
    }).inject({
      method: 'POST',
      url: '/v1/message-batches',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'batch-1',
      },
      payload: batchOf(1001),
    });

    expect(response.statusCode).toBe(422);
    expect(response.headers.ratelimit).toBe('"default";r=500;t=1000');
  });

  it('refuses a batch larger than the burst, which no wait lets through, before validating it', async () => {
    const response = await testApp({ accountRateLimit: SMALL }).inject({
      method: 'POST',
      url: '/v1/message-batches',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'batch-1',
      },
      payload: batchOf(4),
    });

    expect(response.statusCode).toBe(429);
    expect(response.headers['retry-after']).toBe('1');
    expect(response.headers.ratelimit).toBe('"default";r=3;t=0');
  });
});

describe('the per-IP rate limit', () => {
  it('answers 429 before any key lookup once the address is over its burst', async () => {
    const accounts = new InMemoryAccountRepository();
    const apiKeys = new InMemoryApiKeyRepository(accounts);

    const authenticator = new Authenticator({
      apiKeys,
      keys: predictableKeys(),
      clock: new FakeClock(),
      cacheTtlMs: 0,
    });

    const app = testApp({
      ipPolicy: SMALL,
      authenticate: (key) => authenticator.authenticate(key),
    });

    const statuses: number[] = [];

    for (let request = 0; request < 10; request += 1) {
      const response = await app.inject({
        method: 'GET',
        url: '/v1/account',
        headers: {
          authorization: `Bearer mgw_${String(request).padStart(
            43,
            'W',
          )}`,
        },
      });

      statuses.push(response.statusCode);

      if (response.statusCode === 429) {
        expect(response.headers['retry-after']).toBe('1');
        expect(response.headers.ratelimit).toBeUndefined();
        expect(response.json()).toMatchObject({ code: 'rate_limited' });
      }
    }

    expect(statuses).toEqual([
      401,
      401,
      401,
      ...Array.from(
        { length: 7 },
        () => 429,
      ),
    ]);

    expect(apiKeys.lookups).toBeLessThanOrEqual(3);
  });

  it('keeps one bucket per address, from the socket unless the proxy is trusted', async () => {
    const send = async (
      app: ReturnType<typeof testApp>,
      remoteAddress: string,
    ): Promise<number> => (await app.inject({
      method: 'GET',
      url: '/v1/account',
      headers: {
        ...AUTHORIZED,
        'x-forwarded-for': remoteAddress,
      },
      remoteAddress,
    })).statusCode;

    const direct = testApp({
      ipPolicy: {
        perSecond: 1,
        burst: 1,
      },
    });

    expect([
      await send(
        direct,
        '198.51.100.1',
      ),
      await send(
        direct,
        '198.51.100.2',
      ),
      await send(
        direct,
        '198.51.100.1',
      ),
    ]).toEqual([
      200,
      200,
      429,
    ]);

    const proxied = testApp({
      ipPolicy: {
        perSecond: 1,
        burst: 1,
      },
      trustProxy: true,
    });

    const viaProxy = async (forwardedFor: string): Promise<number> => (await proxied.inject({
      method: 'GET',
      url: '/v1/account',
      headers: {
        ...AUTHORIZED,
        'x-forwarded-for': forwardedFor,
      },
      remoteAddress: '192.0.2.10',
    })).statusCode;

    expect([
      await viaProxy('203.0.113.1'),
      await viaProxy('203.0.113.2'),
      await viaProxy('203.0.113.1'),
    ]).toEqual([
      200,
      200,
      429,
    ]);
  });

  it('does not limit the public routes', async () => {
    const app = testApp({
      ipPolicy: {
        perSecond: 1,
        burst: 1,
      },
    });

    for (let request = 0; request < 3; request += 1) {
      const response = await app.inject({
        method: 'GET',
        url: '/health/live',
      });

      expect(response.statusCode).toBe(200);
    }
  });
});

describe('a rate limiter that does not answer', () => {
  it('lets the request through by default, without RateLimit headers, logging one warning and counting it', async () => {
    const metrics = new InProcessMetrics();
    const log = logLines();

    const response = await testApp({
      limiter: unavailableLimiter,
      metrics,
      logger: {
        level: 'warn',
        stream: log.stream,
      },
    }).inject({
      method: 'GET',
      url: '/v1/account',
      headers: AUTHORIZED,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers.ratelimit).toBeUndefined();
    expect(response.headers['ratelimit-policy']).toBeUndefined();
    expect(metrics.count('rate_limiter_unavailable')).toBe(1);

    expect(log.lines.filter((line) => line.level === 40)).toEqual([
      expect.objectContaining({ msg: 'rate limiter unavailable' }),
    ]);
  });

  it('asks no other bucket once one did not answer on a request', async () => {
    const consume = vi.fn<RateLimiter['consume']>()
      .mockRejectedValueOnce(new RateLimiterUnavailableError(new Error('timeout')));

    const response = await testApp({ limiter: { consume } }).inject({
      method: 'GET',
      url: '/v1/account',
      headers: AUTHORIZED,
    });

    expect(response.statusCode).toBe(200);
    expect(consume).toHaveBeenCalledTimes(1);
  });

  it('lets the request through when only the account bucket does not answer', async () => {
    const metrics = new InProcessMetrics();

    const consume = vi.fn<RateLimiter['consume']>()
      .mockResolvedValueOnce({
        allowed: true,
        remaining: 5,
        resetSeconds: 1,
        retryAfterSeconds: 0,
      })
      .mockRejectedValue(new RateLimiterUnavailableError(new Error('timeout')));

    const response = await testApp({
      limiter: { consume },
      metrics,
    }).inject({
      method: 'GET',
      url: '/v1/account',
      headers: AUTHORIZED,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers.ratelimit).toBeUndefined();
    expect(metrics.count('rate_limiter_unavailable')).toBe(1);
  });

  it.each([
    [
      'the IP bucket',
      0,
    ],
    [
      'the account bucket',
      1,
    ],
  ])('answers 503 with Retry-After when failing closed and %s does not answer', async (
    _case,
    answered,
  ) => {
    const consume = vi.fn<RateLimiter['consume']>();

    for (let call = 0; call < answered; call += 1) {
      consume.mockResolvedValueOnce({
        allowed: true,
        remaining: 5,
        resetSeconds: 1,
        retryAfterSeconds: 0,
      });
    }

    consume.mockRejectedValue(new RateLimiterUnavailableError(new Error('timeout')));

    const response = await testApp({
      limiter: { consume },
      failClosed: true,
    }).inject({
      method: 'GET',
      url: '/v1/account',
      headers: AUTHORIZED,
    });

    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('1');
    expect(response.headers.ratelimit).toBeUndefined();

    expect(response.json()).toMatchObject({
      status: 503,
      code: 'rate_limiter_unavailable',
    });
  });

  it('answers 500 for any other failure of the limiter', async () => {
    const response = await testApp({ limiter: { consume: () => Promise.reject(new Error('a bug')) } }).inject({
      method: 'GET',
      url: '/v1/account',
      headers: AUTHORIZED,
    });

    expect(response.statusCode).toBe(500);
  });
});

describe('InProcessMetrics', () => {
  it('counts each name from 0', () => {
    const metrics = new InProcessMetrics();

    metrics.increment('a');
    metrics.increment('a');
    metrics.increment('b');

    expect([
      metrics.count('a'),
      metrics.count('b'),
      metrics.count('c'),
    ]).toEqual([
      2,
      1,
      0,
    ]);
  });
});
