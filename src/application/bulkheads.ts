/** A slot of a provider's bulkhead, held for one call and given back once. */
export interface BulkheadSlot {
  /**
   * Gives the slot back to its bulkhead.
   *
   * @remarks
   * Idempotent: a second call gives nothing back, so a delivery may release in a `finally` the slot it
   * already released after the call.
   */
  release(): void;
}

/**
 * The bulkhead of every provider of one worker: how many calls each provider may have in flight at
 * once (ADR 0008).
 *
 * @remarks
 * The counts live in the worker's memory and bound that worker alone; across a fleet of `n` workers a
 * provider has at most `n` times its limit in flight. A provider without a limit is bounded only by
 * the worker's global in-flight limit, the queue's concurrency.
 */
export class Bulkheads {
  readonly #limits: ReadonlyMap<string, number>;

  readonly #inFlight = new Map<string, number>();

  /**
   * Creates the bulkheads of a worker, every count at zero.
   *
   * @param limits - The most calls each provider may have in flight at once, by provider name.
   */
  constructor(limits: ReadonlyMap<string, number>) {
    this.#limits = limits;
  }

  /**
   * Takes a slot of `provider`'s bulkhead, or returns `null` when every slot is taken.
   *
   * @param provider - The provider the call is for.
   *
   * @returns The slot, to release once the call has answered or thrown, or `null` when the provider is at its limit.
   */
  tryAcquire(provider: string): BulkheadSlot | null {
    const inFlight = this.inFlight(provider);
    const limit = this.#limits.get(provider) ?? Number.POSITIVE_INFINITY;

    if (inFlight >= limit) {
      return null;
    }

    this.#inFlight.set(
      provider,
      inFlight + 1,
    );

    let isReleased = false;

    return {
      release: () => {
        if (isReleased) {
          return;
        }

        isReleased = true;

        this.#inFlight.set(
          provider,
          this.inFlight(provider) - 1,
        );
      },
    };
  }

  /** Returns how many slots of `provider`'s bulkhead are taken now. */
  inFlight(provider: string): number {
    return this.#inFlight.get(provider) ?? 0;
  }
}
