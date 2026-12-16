import type {
  ClaimedDelivery,
  Clock,
  ConsumeOptions,
  ConsumeSummary,
  DeliveryVerdict,
  QueueIncident,
  Timer,
} from '../application/ports.js';

/**
 * A claimed row as its claim returned it, with the token that fences what is done to it.
 */
export interface LeasedDelivery<Claim = ClaimedDelivery> {
  readonly delivery: Claim;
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
 * A verdict to apply to the row of a claim.
 */
export interface SettleEntry<
  Claim = ClaimedDelivery,
  Verdict = DeliveryVerdict,
> {
  readonly leased: LeasedDelivery<Claim>;
  readonly verdict: Verdict;
}

/**
 * The few operations on stored rows the consume loop needs.
 *
 * @remarks
 * A verdict applies only while its row still carries the claim's token; `settle` answers, row by row,
 * whether it did, and `false` means that row's claim was lost.
 */
export interface LeaseStore<
  Claim = ClaimedDelivery,
  Verdict = DeliveryVerdict,
> {
  /**
   * Claims up to `limit` due rows whose lease is absent or over, earliest due first, each under a new token.
   *
   * @throws Whatever the store throws when it cannot be reached.
   */
  claim(request: ClaimRequest): Promise<LeasedDelivery<Claim>[]>;

  /**
   * Applies each entry's verdict to its row, and ends its claim. On the outbox, `ack` removes the row,
   * `retry_later` makes it due at its time and counts a delivery, `release` counts none and makes it due
   * at its time when given, leaving it due as it was otherwise.
   *
   * @remarks
   * Atomic row by row, not as a whole: a row whose claim was lost is left alone and the others apply.
   *
   * @returns Whether each entry's claim was still held, in the order of `entries`.
   *
   * @throws Whatever the store throws when it cannot be reached.
   */
  settle(entries: readonly SettleEntry<Claim, Verdict>[]): Promise<readonly boolean[]>;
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

/** The count of {@link ConsumeSummary} a verdict adds one to when it applies. */
type VerdictCount = 'acked' | 'retried' | 'released';

/**
 * The verdicts the loop makes up itself, and how it counts the verdicts of a queue.
 */
export interface LeaseVerdicts<Verdict> {
  /** The verdict that ends a claim without changing its row: a claim returned after the abort, a batch unfinished at the deadline. */
  readonly release: Verdict;
  /** Returns the verdict of each row of a batch whose handler failed, due again at `at`. */
  failed(at: Date): Verdict;
  /** Returns the count of the summary a verdict that applied adds one to. */
  countOf(verdict: Verdict): VerdictCount;
}

/** The verdicts of the outbox's drain: a failed batch is retried, and each kind is counted by its name. */
export const DELIVERY_VERDICTS: LeaseVerdicts<DeliveryVerdict> = {
  release: { kind: 'release' },
  /** Retries the row at `at`, counting a delivery. */
  failed: (at) => ({
    kind: 'retry_later',
    at,
  }),
  /** Counts each verdict under its own kind. */
  countOf: (verdict) => {
    switch (verdict.kind) {
      case 'ack': {
        return 'acked';
      }

      case 'retry_later': {
        return 'retried';
      }

      case 'release': {
        return 'released';
      }
    }
  },
};

/**
 * What the consume loop runs on, besides the handler and its options.
 */
export interface LeaseConsumerDependencies<
  Claim = ClaimedDelivery,
  Verdict = DeliveryVerdict,
> {
  readonly store: LeaseStore<Claim, Verdict>;
  readonly verdicts: LeaseVerdicts<Verdict>;
  readonly clock: Clock;
  readonly timer: Timer;
  readonly timing: LeaseTiming;
}

/**
 * Handles the work of one claimed batch and says what becomes of each row, in the order it was given.
 */
type LeaseBatchHandler<Claim, Verdict> = (claims: readonly Claim[]) => Promise<readonly Verdict[]>;

/** A claimed batch being handled, and whether its handler has returned. */
interface InFlight<Claim> {
  readonly batch: readonly LeasedDelivery<Claim>[];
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

/** One call of `consume`: its batches in flight, its counts, and the abort it watches for. */
class ConsumeRun<Claim, Verdict> {
  readonly #dependencies: LeaseConsumerDependencies<Claim, Verdict>;

  readonly #handler: LeaseBatchHandler<Claim, Verdict>;

  readonly #options: ConsumeOptions<Claim>;

  readonly #inFlight = new Set<InFlight<Claim>>();

  // Released at the deadline: their late verdicts are ignored, since the claims are no longer theirs.
  readonly #abandoned = new Set<InFlight<Claim>>();

  readonly #aborted: Promise<void>;

  readonly #counts: Counts = {
    acked: 0,
    retried: 0,
    released: 0,
    lostLeases: 0,
  };

  constructor(
    dependencies: LeaseConsumerDependencies<Claim, Verdict>,
    handler: LeaseBatchHandler<Claim, Verdict>,
    options: ConsumeOptions<Claim>,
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
          verdict: this.#dependencies.verdicts.release,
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

  async #claim(limit: number): Promise<LeasedDelivery<Claim>[]> {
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

  #start(batch: readonly LeasedDelivery<Claim>[]): void {
    const entry: InFlight<Claim> = {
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
          verdict: verdicts[index] ?? this.#dependencies.verdicts.release,
        })));
      }).finally(() => {
        this.#inFlight.delete(entry);
      }),
    };

    this.#inFlight.add(entry);
  }

  async #verdictsOf(batch: readonly LeasedDelivery<Claim>[]): Promise<readonly Verdict[]> {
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

  // Every row of a failed batch gets the queue's failure verdict and is reported: the handler said
  // nothing usable about any of them.
  #failed(
    batch: readonly LeasedDelivery<Claim>[],
    error: unknown,
  ): Verdict[] {
    const at = new Date(this.#dependencies.clock.now().getTime() + this.#dependencies.timing.failureRetryDelayMs);

    return batch.map((leased) => {
      this.#report({
        kind: 'handler_failed',
        delivery: leased.delivery,
        error,
      });

      return this.#dependencies.verdicts.failed(at);
    });
  }

  async #settle(entries: readonly SettleEntry<Claim, Verdict>[]): Promise<void> {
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
        this.#counts[this.#dependencies.verdicts.countOf(entry.verdict)] += 1;
      } else {
        this.#counts.lostLeases += 1;

        this.#report({
          kind: 'lost_lease',
          delivery: entry.leased.delivery,
        });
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
        verdict: this.#dependencies.verdicts.release,
      })))),
      ...remaining
        .filter((entry) => entry.isHandled)
        .map((entry) => entry.done),
    ]);
  }

  #report(incident: QueueIncident<Claim>): void {
    this.#options.onIncident?.(incident);
  }
}

/**
 * Runs the consume loop of a leased queue over `dependencies.store`, until `options.signal` aborts and
 * the unfinished batches are released.
 *
 * @remarks
 * Every adapter of {@link MessageQueue} and of {@link WebhookDeliveryQueue} shares this loop, so they
 * differ only in how rows are stored and in `dependencies.verdicts`. Each claim is one batch: one
 * handler call, and one `settle` of all its verdicts.
 *
 * @param dependencies - The store, the queue's verdicts, the clock leases are measured on, the timer and the durations.
 * @param handler - What to do with the rows of each claimed batch.
 * @param options - The concurrency, the stop signal and the shutdown deadline.
 */
export async function consumeLeases<Claim, Verdict>(
  dependencies: LeaseConsumerDependencies<Claim, Verdict>,
  handler: LeaseBatchHandler<Claim, Verdict>,
  options: ConsumeOptions<Claim>,
): Promise<ConsumeSummary> {
  return new ConsumeRun(
    dependencies,
    handler,
    options,
  ).run();
}
