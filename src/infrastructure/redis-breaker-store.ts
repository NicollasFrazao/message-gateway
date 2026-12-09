import type { Redis } from 'ioredis';
import { z } from 'zod';
import { BreakerStoreUnavailableError } from '../application/errors.js';
import type { BreakerOutcome, BreakerStore } from '../application/ports.js';
import {
  CircuitBreaker,
  type BreakerMemory,
  type CircuitBreakerSettings,
} from '../domain/circuit-breaker.js';
import type { RoutePlan } from '../domain/routing.js';
import { defineScript, runScript } from './redis-script.js';

/** What every breaker key starts with, so the breakers never collide with other keys in the database. */
const KEY_PREFIX = 'circuit_breaker:';

/**
 * The breaker of one provider, read, changed by one outcome and written back in one atomic step.
 *
 * @remarks
 * KEYS[1] is the breaker, a JSON string of the domain's `BreakerMemory`: `{"kind":"closed",
 * "failuresAt":[...]}` or `{"kind":"open","openedAt":...}`, times in milliseconds since the epoch. A
 * missing key is a closed breaker with no failures. ARGV is the outcome (`success` or `failure`), the
 * caller's time, the failure threshold, the window and the cooldown.
 *
 * The same rules as `CircuitBreaker.recordSuccess` and `recordFailure`, which the contract suite
 * checks against each other: an open breaker whose cooldown has passed is half-open; a success
 * closes a half-open breaker (the key is deleted), a failure reopens it at `now`; while closed, a
 * failure joins those of the window and opens the breaker at the threshold; anything else changes
 * nothing.
 *
 * The time is the caller's, not Redis `TIME`, so the breaker follows the worker's clock, fake in the
 * tests (ADR 0013). The key never expires: there is one per provider, and an open one must outlive
 * its cooldown to be half-open rather than closed.
 */
const RECORD_SCRIPT = defineScript(`
local outcome = ARGV[1]
local now = tonumber(ARGV[2])
local threshold = tonumber(ARGV[3])
local window = tonumber(ARGV[4])
local cooldown = tonumber(ARGV[5])

local function open_at(time)
  redis.call('SET', KEYS[1], string.format('{"kind":"open","openedAt":%.0f}', time))
end

local stored = redis.call('GET', KEYS[1])
local memory = { kind = 'closed', failuresAt = {} }

if stored then
  memory = cjson.decode(stored)
end

local half_open = memory.kind == 'open' and now - memory.openedAt >= cooldown

if outcome == 'success' then
  if half_open then
    redis.call('DEL', KEYS[1])
  end

  return 1
end

if half_open then
  open_at(now)

  return 1
end

if memory.kind ~= 'closed' then
  return 1
end

local failures = {}

for _, failed_at in ipairs(memory.failuresAt) do
  if failed_at > now - window then
    table.insert(failures, string.format('%.0f', failed_at))
  end
end

table.insert(failures, string.format('%.0f', now))

if #failures >= threshold then
  open_at(now)
else
  redis.call('SET', KEYS[1], '{"kind":"closed","failuresAt":[' .. table.concat(failures, ',') .. ']}')
end

return 1
`);

/** The memory as the script stores it, checked before a breaker is rebuilt from it. */
const storedMemory: z.ZodType<BreakerMemory> = z.discriminatedUnion(
  'kind',
  [
    z.object({
      kind: z.literal('closed'),
      failuresAt: z.array(z.number()),
    }),
    z.object({
      kind: z.literal('open'),
      openedAt: z.number(),
    }),
  ],
);

/**
 * Circuit breakers in Redis, one key per provider, shared by every worker on the same database.
 *
 * @remarks
 * A read is one `MGET` of the plan's keys. A record is one run of a Lua script, by `EVALSHA` or, when
 * Redis does not hold it, `EVAL`, so two workers recording at once never lose an outcome. Any failure
 * of Redis or of what it holds is a {@link BreakerStoreUnavailableError}, so the caller has one error
 * to handle.
 */
export class RedisBreakerStore implements BreakerStore {
  readonly #redis: Redis;

  readonly #settings: CircuitBreakerSettings;

  constructor(
    redis: Redis,
    settings: CircuitBreakerSettings,
  ) {
    this.#redis = redis;
    this.#settings = settings;
  }

  /** {@inheritDoc BreakerStore.read} */
  async read(plan: RoutePlan): Promise<ReadonlyMap<string, CircuitBreaker>> {
    let stored: (string | null)[];

    try {
      stored = await this.#redis.mget(plan.providers.map((provider) => `${KEY_PREFIX}${provider}`));
    } catch (error) {
      throw new BreakerStoreUnavailableError(error);
    }

    return new Map(plan.providers.map((
      provider,
      index,
    ) => [
      provider,
      this.#restore(stored[index] ?? null),
    ]));
  }

  /** {@inheritDoc BreakerStore.record} */
  async record(
    provider: string,
    outcome: BreakerOutcome,
    now: Date,
  ): Promise<void> {
    try {
      await runScript(
        this.#redis,
        RECORD_SCRIPT,
        `${KEY_PREFIX}${provider}`,
        [
          outcome,
          now.getTime(),
          this.#settings.failureThreshold,
          this.#settings.windowMs,
          this.#settings.cooldownMs,
        ],
      );
    } catch (error) {
      throw new BreakerStoreUnavailableError(error);
    }
  }

  /**
   * Rebuilds a breaker from its stored memory, or a closed one when nothing is stored.
   *
   * @throws {@link BreakerStoreUnavailableError} When the stored value is not a breaker's memory.
   */
  #restore(value: string | null): CircuitBreaker {
    if (value === null) {
      return CircuitBreaker.closed(this.#settings);
    }

    try {
      return CircuitBreaker.restore(
        this.#settings,
        storedMemory.parse(JSON.parse(value)),
      );
    } catch (error) {
      throw new BreakerStoreUnavailableError(error);
    }
  }
}
