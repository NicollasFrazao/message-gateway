import type {
  ClaimedDelivery,
  Clock,
  ConsumeOptions,
  ConsumeSummary,
  DeliveryBatchHandler,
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

/** A verdict to apply to the row of a claim. */
export interface SettleEntry {
  readonly leased: LeasedDelivery;
  readonly verdict: DeliveryVerdict;
}

/**
 * The few operations on stored rows the consume loop needs.
 *
 * @remarks
 * A verdict applies only while its row still carries the claim's token; `settle` answers, row by row,
 * whether it did, and `false` means that row's claim was lost.
 */
export interface LeaseStore {
  /**
   * Claims up to `limit` due rows whose lease is absent or over, earliest due first, each under a new token.
   *
   * @throws Whatever the store throws when it cannot be reached.
   */
  claim(request: ClaimRequest): Promise<LeasedDelivery[]>;

  /**
   * Applies each entry's verdict to its row, and ends its claim: `ack` removes the row, `retry_later`
   * makes it due at its time and counts a delivery, `release` counts none and makes it due at its time
   * when given, leaving it due as it was otherwise.
   *
   * @remarks
   * Atomic row by row, not as a whole: a row whose claim was lost is left alone and the others apply.
   *
   * @returns Whether each entry's claim was still held, in the order of `entries`.
   *
   * @throws Whatever the store throws when it cannot be reached.
   */
  settle(entries: readonly SettleEntry[]): Promise<readonly boolean[]>;
}

/** The durations a queue runs with. */
export interface LeaseTiming {
  /** How long a claim holds a row before another consumer may claim it. */
  readonly leaseMs: number;
  /** How long an idle consumer waits before it looks for due rows again. */
  readonly pollIntervalMs: number;
  /** How long after a batch handler fails the rows of its batch become due again. */
  readonly failureRetryDelayMs: number;
}

/** What the consume loop runs on, besides the handler and its options. */
export interface LeaseConsumerDependencies {
  readonly store: LeaseStore;
  readonly clock: Clock;
  readonly timer: Timer;
  readonly timing: LeaseTiming;
}

/** A claimed batch being handled, and whether its handler has returned. */
interface InFlight {
  readonly batch: readonly LeasedDelivery[];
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

/** The verdict that ends a claim without counting a delivery, leaving the row due as it was. */
const RELEASE: DeliveryVerdict = { kind: 'release' };

/** One call of `consume`: its batches in flight, its counts, and the abort it watches for. */
class ConsumeRun {
  readonly #dependencies: LeaseConsumerDependencies;

  readonly #handler: DeliveryBatchHandler;

  readonly #options: ConsumeOptions;

  readonly #inFlight = new Set<InFlight>();

  // Released at the deadline: their late verdicts are ignored, since the claims are no longer theirs.
  readonly #abandoned = new Set<InFlight>();

  readonly #aborted: Promise<void>;

  readonly #counts: Counts = {
    acked: 0,
    retried: 0,
    released: 0,
    lostLeases: 0,
  };

  constructor(
    dependencies: LeaseConsumerDependencies,
    handler: DeliveryBatchHandler,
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

  // The deliveries of every batch in flight: what the concurrency bounds.
  #deliveriesInFlight(): number {
    let count = 0;

    for (const entry of this.#inFlight) {
      count += entry.batch.length;
    }

    return count;
  }

  // Claims what the free slots allow as one batch, then waits: for a batch to finish when every slot
  // is busy, or for the poll interval (or a batch finishing) when fewer rows were due than slots were free.
  async #step(): Promise<void> {
    const free = this.#options.concurrency - this.#deliveriesInFlight();

    if (free > 0) {
      const claimed = await this.#claim(free);

      if (this.#options.signal.aborted) {
        await this.#settle(claimed.map((leased) => ({
          leased,
          verdict: RELEASE,
        })));

        return;
      }

      if (claimed.length > 0) {
        this.#start(claimed);
      }

      if (claimed.length === free) {
        return;
      }
    }

    await this.#waitForWork();
  }

  async #waitForWork(): Promise<void> {
    const batches = [...this.#inFlight].map((entry) => entry.done);

    if (this.#deliveriesInFlight() >= this.#options.concurrency) {
      await Promise.race([
        ...batches,
        this.#aborted,
      ]);

      return;
    }

    const woken = new AbortController();

    await Promise.race([
      ...batches,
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

  #start(batch: readonly LeasedDelivery[]): void {
    const entry: InFlight = {
      batch,
      isHandled: false,
      done: Promise.resolve().then(async () => {
        const verdicts = await this.#verdictsOf(batch);

        entry.isHandled = true;

        if (this.#abandoned.has(entry)) {
          return;
        }

        await this.#settle(batch.map((
          leased,
          index,
        ) => ({
          leased,
          verdict: verdicts[index] ?? RELEASE,
        })));
      }).finally(() => {
        this.#inFlight.delete(entry);
      }),
    };

    this.#inFlight.add(entry);
  }

  async #verdictsOf(batch: readonly LeasedDelivery[]): Promise<readonly DeliveryVerdict[]> {
    try {
      const verdicts = await this.#handler(batch.map((leased) => leased.delivery));

      if (verdicts.length === batch.length) {
        return verdicts;
      }

      return this.#failed(
        batch,
        new Error(`The batch handler returned ${String(verdicts.length)} verdicts for ${String(batch.length)} deliveries.`),
      );
    } catch (error) {
      return this.#failed(
        batch,
        error,
      );
    }
  }

  // Every row of a failed batch is retried and reported: the handler said nothing usable about any of them.
  #failed(
    batch: readonly LeasedDelivery[],
    error: unknown,
  ): DeliveryVerdict[] {
    const at = new Date(this.#dependencies.clock.now().getTime() + this.#dependencies.timing.failureRetryDelayMs);

    return batch.map((leased) => {
      this.#report({
        kind: 'handler_failed',
        delivery: leased.delivery,
        error,
      });

      return {
        kind: 'retry_later',
        at,
      };
    });
  }

  async #settle(entries: readonly SettleEntry[]): Promise<void> {
    if (entries.length === 0) {
      return;
    }

    let applied: readonly boolean[];

    try {
      applied = await this.#dependencies.store.settle(entries);
    } catch (error) {
      this.#report({
        kind: 'store_failed',
        error,
      });

      return;
    }

    for (const [
      index,
      entry,
    ] of entries.entries()) {
      if (applied[index] === true) {
        this.#count(entry.verdict);
      } else {
        this.#counts.lostLeases += 1;

        this.#report({
          kind: 'lost_lease',
          delivery: entry.leased.delivery,
        });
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

  // After the abort: waits for the batches until the deadline, releases every row of those still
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
      this.#abandoned.add(entry);
    }

    await Promise.all([
      this.#settle(unfinished.flatMap((entry) => entry.batch.map((leased) => ({
        leased,
        verdict: RELEASE,
      })))),
      ...remaining
        .filter((entry) => entry.isHandled)
        .map((entry) => entry.done),
    ]);
  }

  #report(incident: QueueIncident): void {
    this.#options.onIncident?.(incident);
  }
}

/**
 * Runs the consume loop of a {@link MessageQueue} over `dependencies.store`, until `options.signal`
 * aborts and the unfinished batches are released.
 *
 * @remarks
 * Every adapter of the port shares this loop, so they differ only in how rows are stored. Each claim
 * is one batch: one handler call, and one `settle` of all its verdicts.
 *
 * @param dependencies - The store, the clock leases are measured on, the timer and the durations.
 * @param handler - What to do with the deliveries of each claimed batch.
 * @param options - The concurrency, the stop signal and the shutdown deadline.
 */
export async function consumeLeases(
  dependencies: LeaseConsumerDependencies,
  handler: DeliveryBatchHandler,
  options: ConsumeOptions,
): Promise<ConsumeSummary> {
  return new ConsumeRun(
    dependencies,
    handler,
    options,
  ).run();
}
