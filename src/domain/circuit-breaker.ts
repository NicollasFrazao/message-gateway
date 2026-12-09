/** When a breaker opens and how long it stays open. */
export interface CircuitBreakerSettings {
  /** How many failures within `windowMs` open the breaker. */
  failureThreshold: number;
  windowMs: number;
  /** How long an open breaker refuses calls before it lets one through to probe the provider. */
  cooldownMs: number;
}

/**
 * The state of a breaker: `closed` lets calls through, `open` refuses them, `half_open` lets a probe
 * through to decide which of the two comes next.
 */
export type CircuitState = 'closed' | 'open' | 'half_open';

/**
 * What a breaker remembers: the times of the recent failures while closed, or since when it is open,
 * in milliseconds since the epoch.
 *
 * @remarks
 * The whole of a breaker's state besides its settings, so a store that keeps it can rebuild the
 * breaker with {@link CircuitBreaker.restore}.
 */
export type BreakerMemory =
  | {
    readonly kind: 'closed';
    readonly failuresAt: readonly number[];
  }
  | {
    readonly kind: 'open';
    readonly openedAt: number;
  };

/**
 * A per-provider circuit breaker, as an immutable value.
 *
 * @remarks
 * Pure: time is passed in, and recording an outcome returns a new breaker instead of changing this
 * one. `open` becomes `half_open` by the passing of time alone, so the state is read with
 * {@link CircuitBreaker.stateAt} and never stored: a probe's outcome turns it into `closed` or `open`.
 */
export class CircuitBreaker {
  readonly settings: CircuitBreakerSettings;

  readonly #memory: BreakerMemory;

  private constructor(
    settings: CircuitBreakerSettings,
    memory: BreakerMemory,
  ) {
    this.settings = settings;
    this.#memory = memory;
  }

  /** Creates a closed breaker with no failures recorded. */
  static closed(settings: CircuitBreakerSettings): CircuitBreaker {
    return new CircuitBreaker(
      settings,
      {
        kind: 'closed',
        failuresAt: [],
      },
    );
  }

  /**
   * Rebuilds a breaker from the memory a store kept.
   *
   * @remarks
   * The memory is taken as it is: failures already out of the window are dropped by the next
   * {@link CircuitBreaker.recordFailure}, and never count towards opening.
   */
  static restore(
    settings: CircuitBreakerSettings,
    memory: BreakerMemory,
  ): CircuitBreaker {
    return new CircuitBreaker(
      settings,
      memory.kind === 'open'
        ? {
            kind: 'open',
            openedAt: memory.openedAt,
          }
        : {
            kind: 'closed',
            failuresAt: [...memory.failuresAt],
          },
    );
  }

  /**
   * Returns when the cooldown of an open breaker ends and it lets a probe through, or `null` when it
   * is closed.
   *
   * @remarks
   * A breaker whose cooldown has already ended (half-open) returns a time in the past.
   */
  cooldownEndsAt(): Date | null {
    if (this.#memory.kind !== 'open') {
      return null;
    }

    return new Date(this.#memory.openedAt + this.settings.cooldownMs);
  }

  /** Returns the state at `now`: an open breaker whose cooldown has passed is `half_open`. */
  stateAt(now: Date): CircuitState {
    if (
      this.#memory.kind === 'open'
      && now.getTime() - this.#memory.openedAt >= this.settings.cooldownMs
    ) {
      return 'half_open';
    }

    return this.#memory.kind;
  }

  /** Tells whether a call to the provider may be made at `now`. */
  allowsCall(now: Date): boolean {
    return this.stateAt(now) !== 'open';
  }

  /**
   * Records a successful call.
   *
   * @remarks
   * A success closes a half-open breaker and forgets its failures. A success while closed leaves the
   * failures in the window, which is a count of failures, not a run of them. A late success while
   * open (a call made before it opened) changes nothing.
   */
  recordSuccess(now: Date): CircuitBreaker {
    if (this.stateAt(now) === 'half_open') {
      return CircuitBreaker.closed(this.settings);
    }

    return this;
  }

  /**
   * Records a failed call.
   *
   * @remarks
   * While closed, the failure joins those of the last `windowMs`, and the breaker opens when they
   * reach `failureThreshold`. A failed probe while half-open opens it again, for a full cooldown. A
   * late failure while open changes nothing.
   */
  recordFailure(now: Date): CircuitBreaker {
    const state = this.stateAt(now);

    if (state === 'half_open') {
      return this.#openAt(now);
    }

    if (this.#memory.kind !== 'closed') {
      return this;
    }

    const windowStart = now.getTime() - this.settings.windowMs;

    const failuresAt = [
      ...this.#memory.failuresAt.filter((failedAt) => failedAt > windowStart),
      now.getTime(),
    ];

    if (failuresAt.length >= this.settings.failureThreshold) {
      return this.#openAt(now);
    }

    return new CircuitBreaker(
      this.settings,
      {
        kind: 'closed',
        failuresAt,
      },
    );
  }

  #openAt(now: Date): CircuitBreaker {
    return new CircuitBreaker(
      this.settings,
      {
        kind: 'open',
        openedAt: now.getTime(),
      },
    );
  }
}
