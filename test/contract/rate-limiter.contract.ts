import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { RateLimiter } from '../../src/application/ports.js';
import type { ContractCase } from './contract-case.js';

/** What the contract needs from each adapter's test file. */
export interface RateLimiterFixture {
  limiter: RateLimiter;
  /**
   * Lets `milliseconds` pass on the limiter's clock: the fake clock moves in memory, real time passes
   * on Redis, whose `TIME` is the clock.
   */
  advance: (milliseconds: number) => Promise<void>;
}

/** A key no other case or run uses, since the Redis database is shared by the whole run. */
const newKey = (): string => `acct-${randomUUID()}`;

/**
 * The behaviour every {@link RateLimiter} shares; each adapter's test file runs every case.
 *
 * @remarks
 * The policies refill slowly enough that the few milliseconds a Redis round trip takes never add a
 * whole token; only `advance` does.
 */
export const rateLimiterContract: readonly ContractCase<RateLimiterFixture>[] = [
  {
    name: 'a new key starts full, allows its burst at once, then refuses',
    check: async ({ limiter }) => {
      const key = newKey();

      const policy = {
        perSecond: 1,
        burst: 3,
      };

      const allowed = [
        await limiter.consume(
          key,
          1,
          policy,
        ),
        await limiter.consume(
          key,
          1,
          policy,
        ),
        await limiter.consume(
          key,
          1,
          policy,
        ),
      ];

      const refused = await limiter.consume(
        key,
        1,
        policy,
      );

      expect(allowed.map((decision) => [
        decision.allowed,
        decision.remaining,
        decision.retryAfterSeconds,
      ])).toEqual([
        [
          true,
          2,
          0,
        ],
        [
          true,
          1,
          0,
        ],
        [
          true,
          0,
          0,
        ],
      ]);

      expect(refused).toEqual({
        allowed: false,
        remaining: 0,
        resetSeconds: 3,
        retryAfterSeconds: 1,
      });
    },
  },
  {
    name: 'refills at the rate, never above the burst',
    check: async ({
      limiter,
      advance,
    }) => {
      const key = newKey();

      const policy = {
        perSecond: 10,
        burst: 2,
      };

      await limiter.consume(
        key,
        2,
        policy,
      );

      const empty = await limiter.consume(
        key,
        1,
        policy,
      );

      await advance(150);

      const refilledOne = await limiter.consume(
        key,
        1,
        policy,
      );

      await advance(1000);

      const overBurst = await limiter.consume(
        key,
        3,
        policy,
      );

      const full = await limiter.consume(
        key,
        2,
        policy,
      );

      expect(empty.allowed).toBe(false);
      expect(refilledOne.allowed).toBe(true);

      expect(overBurst).toMatchObject({
        allowed: false,
        remaining: 2,
        resetSeconds: 0,
        retryAfterSeconds: 1,
      });

      expect(full).toMatchObject({
        allowed: true,
        remaining: 0,
      });
    },
  },
  {
    name: 'takes the whole cost at once, and nothing from a consume it refuses',
    check: async ({ limiter }) => {
      const key = newKey();

      const policy = {
        perSecond: 1,
        burst: 5,
      };

      const first = await limiter.consume(
        key,
        3,
        policy,
      );

      const refused = await limiter.consume(
        key,
        3,
        policy,
      );

      const rest = await limiter.consume(
        key,
        2,
        policy,
      );

      expect(first).toEqual({
        allowed: true,
        remaining: 2,
        resetSeconds: 3,
        retryAfterSeconds: 0,
      });

      expect(refused).toEqual({
        allowed: false,
        remaining: 2,
        resetSeconds: 3,
        retryAfterSeconds: 1,
      });

      expect(rest).toMatchObject({
        allowed: true,
        remaining: 0,
      });
    },
  },
  {
    name: 'keeps one bucket per key',
    check: async ({ limiter }) => {
      const drained = newKey();
      const other = newKey();

      const policy = {
        perSecond: 1,
        burst: 1,
      };

      await limiter.consume(
        drained,
        1,
        policy,
      );

      const refused = await limiter.consume(
        drained,
        1,
        policy,
      );

      const untouched = await limiter.consume(
        other,
        1,
        policy,
      );

      expect(refused.allowed).toBe(false);
      expect(untouched.allowed).toBe(true);
    },
  },
];
