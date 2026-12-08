import { describe, expect, it, vi } from 'vitest';
import type { QueueStats } from '../../../src/application/ports.js';
import { AUTHORIZED, testApp } from '../../support/http.js';

const SMS = {
  channel: 'sms',
  recipient: '+55 11 98765-4321',
  content: { text: 'Your code is 1234' },
};

/** Stats whose oldest due row is `oldestPendingAgeSeconds` old, counting each read. */
function statsAged(oldestPendingAgeSeconds: number) {
  const snapshot = vi.fn<QueueStats['snapshot']>().mockResolvedValue({
    pending: 7,
    oldestPendingAgeSeconds,
  });

  return { snapshot };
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

describe('backpressure on submissions', () => {
  it('refuses every POST under /v1/ with 503 queue_lagging and Retry-After past the threshold, keeping the RateLimit headers', async () => {
    const app = testApp({
      queueStats: statsAged(61),
      maxQueueLagSeconds: 60,
    });

    for (const [
      url,
      payload,
    ] of [
        [
          '/v1/messages',
          SMS,
        ],
        [
          '/v1/message-batches',
          { messages: [SMS] },
        ],
        [
          '/v1/opt-outs',
          {
            channel: 'sms',
            recipient: '+55 11 98765-4321',
          },
        ],
      ] as const) {
      const response = await app.inject({
        method: 'POST',
        url,
        headers: {
          ...AUTHORIZED,
          'idempotency-key': `key-${url}`,
        },
        payload,
      });

      expect(response.statusCode).toBe(503);
      expect(response.headers['retry-after']).toBe('10');
      expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
      expect(response.headers.ratelimit).toBeDefined();
      expect(response.headers['ratelimit-policy']).toBeDefined();

      expect(response.json()).toMatchObject({
        status: 503,
        code: 'queue_lagging',
      });
    }
  });

  it('never refuses a GET', async () => {
    const queueStats = statsAged(3600);

    const response = await testApp({
      queueStats,
      maxQueueLagSeconds: 60,
    }).inject({
      method: 'GET',
      url: '/v1/messages',
      headers: AUTHORIZED,
    });

    expect(response.statusCode).toBe(200);
    expect(queueStats.snapshot).not.toHaveBeenCalled();
  });

  it('lets a submission through at the threshold', async () => {
    const response = await testApp({
      queueStats: statsAged(60),
      maxQueueLagSeconds: 60,
    }).inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'at-threshold',
      },
      payload: SMS,
    });

    expect(response.statusCode).toBe(201);
  });

  it('answers 401 before reading the queue, and leaves the public routes alone', async () => {
    const queueStats = statsAged(3600);

    const app = testApp({
      queueStats,
      maxQueueLagSeconds: 60,
    });

    const unauthenticated = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: SMS,
    });

    const strict = await app.inject({
      method: 'POST',
      url: '/v1/test/strict',
      headers: AUTHORIZED,
      payload: { displayName: 'x' },
    });

    expect(unauthenticated.statusCode).toBe(401);
    expect(strict.statusCode).toBe(503);
    expect(queueStats.snapshot).toHaveBeenCalledTimes(1);
  });

  it('lets a submission through and logs a warning when the queue cannot be read', async () => {
    const log = logLines();

    const response = await testApp({
      queueStats: { snapshot: () => Promise.reject(new Error('connection terminated')) },
      maxQueueLagSeconds: 60,
      logger: {
        level: 'warn',
        stream: log.stream,
      },
    }).inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        ...AUTHORIZED,
        'idempotency-key': 'stats-down',
      },
      payload: SMS,
    });

    expect(response.statusCode).toBe(201);

    expect(log.lines.filter((line) => line.level === 40)).toEqual([
      expect.objectContaining({ msg: 'queue stats unavailable; submission let through' }),
    ]);
  });
});
