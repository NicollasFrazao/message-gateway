import { describe, expect, it } from 'vitest';
import { createRedis } from '../../../src/infrastructure/redis.js';

describe('createRedis', () => {
  it('reads a redis:// URL, database included, with the fail-fast settings', () => {
    const redis = createRedis({ url: 'redis://127.0.0.1:1/3' });

    try {
      expect(redis.options).toMatchObject({
        host: '127.0.0.1',
        port: 1,
        db: 3,
        connectTimeout: 1000,
        commandTimeout: 500,
        maxRetriesPerRequest: 1,
      });

      expect([
        1,
        2,
        20,
      ].map((attempts) => redis.options.retryStrategy?.(attempts))).toEqual([
        50,
        100,
        500,
      ]);
    } finally {
      redis.disconnect();
    }
  });

  it('opens a Unix socket on the given database', () => {
    const redis = createRedis({
      path: '/nonexistent/redis.sock',
      db: 4,
    });

    try {
      expect(redis.options).toMatchObject({
        path: '/nonexistent/redis.sock',
        db: 4,
      });
    } finally {
      redis.disconnect();
    }
  });
});
