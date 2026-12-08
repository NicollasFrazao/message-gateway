import type { Clock, RateLimitDecision, RateLimiter } from '../../src/application/ports.js';
import type { RateLimit } from '../../src/domain/account.js';

const MS_PER_SECOND = 1000;

/** A bucket as the Redis script stores it: tokens, possibly a fraction, as of `refilledAt`. */
interface Bucket {
  tokens: number;
  refilledAt: number;
}

/**
 * The token bucket of `RedisRateLimiter`, in a map, on an injected clock.
 *
 * @remarks
 * The same arithmetic as the Lua script, so the contract runs on both; time moves only when the test
 * moves the clock. Unlike the script, a full bucket is not dropped, which no decision can tell apart.
 */
export class InMemoryRateLimiter implements RateLimiter {
  readonly #clock: Clock;

  readonly #buckets = new Map<string, Bucket>();

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  /** {@inheritDoc RateLimiter.consume} */
  consume(
    key: string,
    cost: number,
    policy: RateLimit,
  ): Promise<RateLimitDecision> {
    const now = this.#clock.now().getTime();

    const bucket = this.#buckets.get(key) ?? {
      tokens: policy.burst,
      refilledAt: now,
    };

    const elapsedSeconds = Math.max(
      0,
      now - bucket.refilledAt,
    ) / MS_PER_SECOND;

    let tokens = Math.min(
      policy.burst,
      bucket.tokens + elapsedSeconds * policy.perSecond,
    );

    const allowed = cost <= tokens;

    if (allowed) {
      tokens -= cost;
    }

    this.#buckets.set(
      key,
      {
        tokens,
        refilledAt: now,
      },
    );

    const missing = Math.min(
      cost,
      policy.burst,
    ) - tokens;

    return Promise.resolve({
      allowed,
      remaining: Math.floor(tokens),
      resetSeconds: Math.ceil((policy.burst - tokens) / policy.perSecond),
      retryAfterSeconds: allowed ? 0 : Math.max(
        1,
        Math.ceil(missing / policy.perSecond),
      ),
    });
  }
}
