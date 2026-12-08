import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { RateLimiterUnavailableError } from '../../src/application/errors.js';
import { createRedis } from '../../src/infrastructure/redis.js';
import { RedisRateLimiter } from '../../src/infrastructure/redis-rate-limiter.js';
import { rateLimiterContract } from '../contract/rate-limiter.contract.js';
import { testRedis } from './helpers.js';

const redis = testRedis();
const otherRedis = testRedis();

const policy = {
  perSecond: 1,
  burst: 2,
};

afterAll(async () => {
  await redis.quit();
  await otherRedis.quit();
});

describe('RateLimiter in Redis', () => {
  it.each(rateLimiterContract)('$name', async ({ check }) => {
    await check({
      limiter: new RedisRateLimiter(redis),
      advance: (milliseconds) => sleep(milliseconds),
    });
  });
});

describe('RedisRateLimiter', () => {
  it('shares one bucket between limiters on different clients', async () => {
    const key = `acct-${randomUUID()}`;
    const first = new RedisRateLimiter(redis);
    const second = new RedisRateLimiter(otherRedis);

    const decisions = [
      await first.consume(
        key,
        1,
        policy,
      ),
      await second.consume(
        key,
        1,
        policy,
      ),
      await first.consume(
        key,
        1,
        policy,
      ),
    ];

    expect(decisions.map((decision) => decision.allowed)).toEqual([
      true,
      true,
      false,
    ]);
  });

  it('stores the bucket under a prefixed key that expires once it would be full', async () => {
    const key = `acct-${randomUUID()}`;

    await new RedisRateLimiter(redis).consume(
      key,
      1,
      policy,
    );

    const ttl = await redis.pttl(`rate_limit:${key}`);

    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(1000);
  });

  it('loads the script again with EVAL after SCRIPT FLUSH', async () => {
    const key = `acct-${randomUUID()}`;
    const limiter = new RedisRateLimiter(redis);

    const evalSpy = vi.spyOn(
      redis,
      'eval',
    );

    try {
      await limiter.consume(
        key,
        1,
        policy,
      );

      await redis.script('FLUSH');
      evalSpy.mockClear();

      const afterFlush = await limiter.consume(
        key,
        1,
        policy,
      );

      const cached = await limiter.consume(
        key,
        1,
        policy,
      );

      expect(afterFlush).toMatchObject({
        allowed: true,
        remaining: 0,
      });

      expect(cached.allowed).toBe(false);
      expect(evalSpy).toHaveBeenCalledTimes(1);
    } finally {
      evalSpy.mockRestore();
    }
  });

  it('rejects with RateLimiterUnavailableError when Redis cannot be reached', async () => {
    const unreachable = createRedis({
      path: `/nonexistent/${randomUUID()}.sock`,
      db: 0,
    });

    try {
      const consumed = new RedisRateLimiter(unreachable).consume(
        'acct-unreachable',
        1,
        policy,
      );

      await expect(consumed).rejects.toBeInstanceOf(RateLimiterUnavailableError);
      await expect(consumed).rejects.toHaveProperty('cause');
    } finally {
      unreachable.disconnect();
    }
  });

  it('rejects with RateLimiterUnavailableError when the script fails', async () => {
    const limiter = new RedisRateLimiter(redis);

    await expect(limiter.consume(
      `acct-${randomUUID()}`,
      1,
      {
        perSecond: 0,
        burst: 1,
      },
    )).rejects.toBeInstanceOf(RateLimiterUnavailableError);
  });
});
