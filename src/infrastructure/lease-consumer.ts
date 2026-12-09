import type {
  ClaimedDelivery,
  Clock,
  ConsumeOptions,
  ConsumeSummary,
  DeliveryHandler,
  DeliveryVerdict,
  QueueIncident,
  Timer,
} from '../application/ports.js';

/** A delivery as its claim returned it, with the token that fences what is done to its row. */
export interface LeasedDelivery {
  readonly delivery: ClaimedDelivery;
  readonly claimToken: string;
}

/** What a claim asks of the store. */
export interface ClaimRequest {
  /** The most rows to claim. */
  readonly limit: number;
  /** The time a row's availability and an old lease are compared with. */
  readonly now: Date;
  /** The end of the new lease. */
  readonly leaseExpiresAt: Date;
}

/**
 * The few operations on stored rows the consume loop needs, each one atomic.
 *
 * @remarks
 * `ack`, `retryLater` and `release` apply only while the row still carries the claim's token, and
 * answer whether they did; `false` means the claim was lost.
 */
export interface LeaseStore {
  /**
   * Claims up to `limit` due rows whose lease is absent or over, earliest due first, each under a new token.
   *
   * @throws Whatever the store throws when it cannot be reached.
   */
  claim(request: ClaimRequest): Promise<LeasedDelivery[]>;

  /**
   * Removes the row.
   *
   * @throws Whatever the store throws when it cannot be reached.
   */
  ack(leased: LeasedDelivery): Promise<boolean>;

  /**
   * Makes the row due at `at`, counts a delivery and ends the claim.
   *
   * @throws Whatever the store throws when it cannot be reached.
   */
  retryLater(
    leased: LeasedDelivery,
    at: Date,
  ): Promise<boolean>;

  /**
   * Ends the claim without counting a delivery, making the row due at `at` when given and leaving it
   * due as it was otherwise.
   *
   * @throws Whatever the store throws when it cannot be reached.
   */
  release(
    leased: LeasedDelivery,
    at?: Date,
  ): Promise<boolean>;
}

/** The durations a queue runs with. */
export interface LeaseTiming {
  /** How long a claim holds a row before another consumer may claim it. */
  readonly leaseMs: number;
  /** How long an idle consumer waits before it looks for due rows again. */
  readonly pollIntervalMs: number;
  /** How long after a handler throws its row becomes due again. */
  readonly failureRetryDelayMs: number;
}

/** What the consume loop runs on, besides the handler and its options. */
export interface LeaseConsumerDependencies {
  readonly store: LeaseStore;
  readonly clock: Clock;
  readonly timer: Timer;
  readonly timing: LeaseTiming;
}

/** A delivery being handled, and whether its handler has returned. */
interface InFlight {
  readonly leased: LeasedDelivery;
  readonly done: Promise<void>;
  isHandled: boolean;
}

/** The counts of {@link ConsumeSummary}, as one run adds them up. */
interface Counts {
  acked: number;
  retried: number;
  released: number;
  lostLeases: number;
}

/** One call of `consume`: its in-flight deliveries, its counts, and the abort it watches for. */
class ConsumeRun {
  readonly #dependencies: LeaseConsumerDependencies;

  readonly #handler: DeliveryHandler;

  readonly #options: ConsumeOptions;

  readonly #inFlight = new Set<InFlight>();

  // Released at the deadline: their late verdicts are ignored, since the claim is no longer theirs.
  readonly #abandoned = new Set<LeasedDelivery>();

  readonly #aborted: Promise<void>;

  readonly #counts: Counts = {
    acked: 0,
    retried: 0,
    released: 0,
    lostLeases: 0,
  };

  constructor(
    dependencies: LeaseConsumerDependencies,
    handler: DeliveryHandler,
    options: ConsumeOptions,
  ) {
    this.#dependencies = dependencies;
    this.#handler = handler;
    this.#options = options;

    this.#aborted = new Promise((resolve) => {
      if (options.signal.aborted) {
        resolve();

        return;
      }

      options.signal.addEventListener(
        'abort',
        () => {
          resolve();
        },
        { once: true },
      );
    });
  }

  async run(): Promise<ConsumeSummary> {
    while (!this.#options.signal.aborted) {
      await this.#step();
    }

    await this.#stop();

    return { ...this.#counts };
  }

  // Claims what the free slots allow, then waits: for a slot when every one is busy, or for the poll
  // interval (or a handler finishing) when fewer rows were due than slots were free.
  async #step(): Promise<void> {
    const free = this.#options.concurrency - this.#inFlight.size;

    if (free > 0) {
      const claimed = await this.#claim(free);

      if (this.#options.signal.aborted) {
        await Promise.all(claimed.map(async (leased) => this.#release(leased)));

        return;
      }

      for (const leased of claimed) {
        this.#start(leased);
      }

      if (claimed.length === free) {
        return;
      }
    }

    await this.#waitForWork();
  }

  async #waitForWork(): Promise<void> {
    const handlers = [...this.#inFlight].map((entry) => entry.done);

    if (this.#inFlight.size >= this.#options.concurrency) {
      await Promise.race([
        ...handlers,
        this.#aborted,
      ]);

      return;
    }

    const woken = new AbortController();

    await Promise.race([
      ...handlers,
      this.#dependencies.timer.wait(
        this.#dependencies.timing.pollIntervalMs,
        AbortSignal.any([
          this.#options.signal,
          woken.signal,
        ]),
      ),
    ]);

    woken.abort();
  }

  async #claim(limit: number): Promise<LeasedDelivery[]> {
    const now = this.#dependencies.clock.now();

    try {
      return await this.#dependencies.store.claim({
        limit,
        now,
        leaseExpiresAt: new Date(now.getTime() + this.#dependencies.timing.leaseMs),
      });
    } catch (error) {
      this.#report({
        kind: 'store_failed',
        error,
      });

      return [];
    }
  }

  #start(leased: LeasedDelivery): void {
    const entry: InFlight = {
      leased,
      isHandled: false,
      done: Promise.resolve().then(async () => {
        const verdict = await this.#verdictOf(leased);

        entry.isHandled = true;

        await this.#apply(
          leased,
          verdict,
        );
      }).finally(() => {
        this.#inFlight.delete(entry);
      }),
    };

    this.#inFlight.add(entry);
  }

  async #verdictOf(leased: LeasedDelivery): Promise<DeliveryVerdict> {
    try {
      return await this.#handler(leased.delivery);
    } catch (error) {
      this.#report({
        kind: 'handler_failed',
        delivery: leased.delivery,
        error,
      });

      return {
        kind: 'retry_later',
        at: new Date(this.#dependencies.clock.now().getTime() + this.#dependencies.timing.failureRetryDelayMs),
      };
    }
  }

  async #apply(
    leased: LeasedDelivery,
    verdict: DeliveryVerdict,
  ): Promise<void> {
    if (this.#abandoned.has(leased)) {
      return;
    }

    await this.#settle(
      leased,
      verdict,
    );
  }

  async #settle(
    leased: LeasedDelivery,
    verdict: DeliveryVerdict,
  ): Promise<void> {
    try {
      const isApplied = await this.#write(
        leased,
        verdict,
      );

      if (isApplied) {
        this.#count(verdict);

        return;
      }

      this.#counts.lostLeases += 1;

      this.#report({
        kind: 'lost_lease',
        delivery: leased.delivery,
      });
    } catch (error) {
      this.#report({
        kind: 'store_failed',
        error,
      });
    }
  }

  #write(
    leased: LeasedDelivery,
    verdict: DeliveryVerdict,
  ): Promise<boolean> {
    const { store } = this.#dependencies;

    switch (verdict.kind) {
      case 'ack': {
        return store.ack(leased);
      }

      case 'retry_later': {
        return store.retryLater(
          leased,
          verdict.at,
        );
      }

      case 'release': {
        return store.release(
          leased,
          verdict.at,
        );
      }
    }
  }

  #count(verdict: DeliveryVerdict): void {
    switch (verdict.kind) {
      case 'ack': {
        this.#counts.acked += 1;
        break;
      }

      case 'retry_later': {
        this.#counts.retried += 1;
        break;
      }

      case 'release': {
        this.#counts.released += 1;
        break;
      }
    }
  }

  // After the abort: waits for the handlers until the deadline, releases the rows of those still
  // running, and waits for the verdicts of those that returned to be written.
  async #stop(): Promise<void> {
    const finished = new AbortController();

    await Promise.race([
      Promise.all([...this.#inFlight].map((entry) => entry.done)),
      this.#dependencies.timer.wait(
        this.#options.shutdownDeadlineMs,
        finished.signal,
      ),
    ]);

    finished.abort();

    const remaining = [...this.#inFlight];
    const unfinished = remaining.filter((entry) => !entry.isHandled);

    for (const entry of unfinished) {
      this.#abandoned.add(entry.leased);
    }

    await Promise.all([
      ...unfinished.map(async (entry) => this.#release(entry.leased)),
      ...remaining
        .filter((entry) => entry.isHandled)
        .map((entry) => entry.done),
    ]);
  }

  async #release(leased: LeasedDelivery): Promise<void> {
    await this.#settle(
      leased,
      { kind: 'release' },
    );
  }

  #report(incident: QueueIncident): void {
    this.#options.onIncident?.(incident);
  }
}

/**
 * Runs the consume loop of a {@link MessageQueue} over `dependencies.store`, until `options.signal`
 * aborts and the unfinished deliveries are released.
 *
 * @remarks
 * Every adapter of the port shares this loop, so they differ only in how rows are stored.
 *
 * @param dependencies - The store, the clock leases are measured on, the timer and the durations.
 * @param handler - What to do with each claimed delivery.
 * @param options - The concurrency, the stop signal and the shutdown deadline.
 */
export async function consumeLeases(
  dependencies: LeaseConsumerDependencies,
  handler: DeliveryHandler,
  options: ConsumeOptions,
): Promise<ConsumeSummary> {
  return new ConsumeRun(
    dependencies,
    handler,
    options,
  ).run();
}
