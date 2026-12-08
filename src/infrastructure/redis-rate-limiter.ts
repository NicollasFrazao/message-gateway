import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { RateLimiterUnavailableError } from '../application/errors.js';
import type { RateLimitDecision, RateLimiter } from '../application/ports.js';
import type { RateLimit } from '../domain/account.js';

const MICROSECONDS_PER_SECOND = 1_000_000;

/** What every bucket key starts with, so the buckets never collide with other keys in the database. */
const KEY_PREFIX = 'rate_limit:';

/** The number of values the script returns. */
const REPLY_LENGTH = 4;

/**
 * The token bucket, read, refilled, taken from and written back in one atomic step.
 *
 * @remarks
 * KEYS[1] is the bucket, a hash of `tokens` (a fraction) and `ts` (the microsecond it was last
 * refilled to). ARGV is the burst, the refill rate per second and the cost.
 *
 * The clock is Redis `TIME`, never the caller's: every API replica refills the same bucket from the
 * same clock, so a replica whose clock runs ahead cannot hand out tokens early. A clock that steps
 * back refills nothing, rather than taking tokens away.
 *
 * The key expires once the bucket would be full again, when it holds nothing a new, full bucket
 * would not. A refused consume still writes the refill, which changes no decision: the tokens are
 * what they would be computed to be on the next call.
 *
 * It returns whether the consume was allowed (1 or 0), the whole tokens left, and the microseconds
 * until the bucket is full and until the same cost could pass.
 */
const TOKEN_BUCKET_SCRIPT = `
local burst = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])

local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000000 + tonumber(time[2])

local state = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(state[1])
local ts = tonumber(state[2])

if tokens == nil or ts == nil then
  tokens = burst
  ts = now
end

local elapsed = math.max(0, now - ts)
tokens = math.min(burst, tokens + elapsed * rate / 1000000)

local allowed = 0

if cost <= tokens then
  tokens = tokens - cost
  allowed = 1
end

local full_in = math.ceil((burst - tokens) * 1000000 / rate)
local retry_in = 0

if allowed == 0 then
  retry_in = math.ceil((math.min(cost, burst) - tokens) * 1000000 / rate)
end

redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.max(1, math.ceil(full_in / 1000)))

return { allowed, math.floor(tokens), full_in, retry_in }
`;

// eslint-disable-next-line sonarjs/hashing -- SHA-1 is how EVALSHA names a script, not a security hash.
const TOKEN_BUCKET_SHA = createHash('sha1').update(TOKEN_BUCKET_SCRIPT).digest('hex');

/** The four integers the script returns. */
type ScriptReply = [number, number, number, number];

/**
 * Rate limits as token buckets in Redis, shared by every process on the same database.
 *
 * @remarks
 * Each consume is one round trip: `EVALSHA` of the cached script, or, when Redis does not know it
 * (after a restart or a `SCRIPT FLUSH`), one `EVAL` that caches it again. Any failure of Redis or of
 * its reply is a {@link RateLimiterUnavailableError}, so the caller has one error to handle.
 */
export class RedisRateLimiter implements RateLimiter {
  readonly #redis: Redis;

  constructor(redis: Redis) {
    this.#redis = redis;
  }

  /** {@inheritDoc RateLimiter.consume} */
  async consume(
    key: string,
    cost: number,
    policy: RateLimit,
  ): Promise<RateLimitDecision> {
    const reply = await this.#run(
      `${KEY_PREFIX}${key}`,
      [
        policy.burst,
        policy.perSecond,
        cost,
      ],
    );

    const [
      allowed,
      remaining,
      fullInMicroseconds,
      retryInMicroseconds,
    ] = reply;

    return {
      allowed: allowed === 1,
      remaining,
      resetSeconds: Math.ceil(fullInMicroseconds / MICROSECONDS_PER_SECOND),
      retryAfterSeconds: allowed === 1 ? 0 : Math.max(
        1,
        Math.ceil(retryInMicroseconds / MICROSECONDS_PER_SECOND),
      ),
    };
  }

  /**
   * Runs the script on `key`, by its hash first and by its text when Redis does not hold it.
   *
   * @throws {@link RateLimiterUnavailableError} When Redis fails or answers something else.
   */
  async #run(
    key: string,
    args: readonly number[],
  ): Promise<ScriptReply> {
    try {
      const reply = await this.#redis.evalsha(
        TOKEN_BUCKET_SHA,
        1,
        key,
        ...args,
      ).catch(async (error: unknown) => {
        if (!isNoScript(error)) {
          throw error;
        }

        return this.#redis.eval(
          TOKEN_BUCKET_SCRIPT,
          1,
          key,
          ...args,
        );
      });

      return toScriptReply(reply);
    } catch (error) {
      throw new RateLimiterUnavailableError(error);
    }
  }
}

/** Tells whether Redis refused `EVALSHA` because it does not hold the script. */
function isNoScript(error: unknown): boolean {
  return error instanceof Error
    && error.message.startsWith('NOSCRIPT');
}

/**
 * Checks that the script answered four integers.
 *
 * @throws {@link Error} When it answered anything else.
 */
function toScriptReply(reply: unknown): ScriptReply {
  if (
    !Array.isArray(reply)
    || reply.length !== REPLY_LENGTH
    || !reply.every((value) => Number.isInteger(value))
  ) {
    throw new Error('unexpected reply from the token bucket script');
  }

  return reply as ScriptReply;
}
