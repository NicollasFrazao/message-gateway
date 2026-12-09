import type { BreakerOutcome, BreakerStore } from '../../src/application/ports.js';
import { CircuitBreaker, type CircuitBreakerSettings } from '../../src/domain/circuit-breaker.js';
import type { RoutePlan } from '../../src/domain/routing.js';

/**
 * The breakers of `RedisBreakerStore`, as domain values in a map.
 *
 * @remarks
 * The domain's own {@link CircuitBreaker} does the arithmetic the Lua script repeats, so the contract
 * suite running on both checks the script against the domain. One instance given to two workers
 * shares its state between them, as Redis does between processes.
 */
export class InMemoryBreakerStore implements BreakerStore {
  readonly #settings: CircuitBreakerSettings;

  readonly #breakers = new Map<string, CircuitBreaker>();

  constructor(settings: CircuitBreakerSettings) {
    this.#settings = settings;
  }

  /** {@inheritDoc BreakerStore.read} */
  read(plan: RoutePlan): Promise<ReadonlyMap<string, CircuitBreaker>> {
    return Promise.resolve(new Map(plan.providers.map((provider) => [
      provider,
      this.#breakerOf(provider),
    ])));
  }

  /** {@inheritDoc BreakerStore.record} */
  record(
    provider: string,
    outcome: BreakerOutcome,
    now: Date,
  ): Promise<void> {
    const breaker = this.#breakerOf(provider);

    this.#breakers.set(
      provider,
      outcome === 'success' ? breaker.recordSuccess(now) : breaker.recordFailure(now),
    );

    return Promise.resolve();
  }

  #breakerOf(provider: string): CircuitBreaker {
    return this.#breakers.get(provider) ?? CircuitBreaker.closed(this.#settings);
  }
}
