import type { Clock, QueueSnapshot, QueueStats } from '../../src/application/ports.js';
import type { InMemoryOutbox } from './in-memory-submission.js';

const MS_PER_SECOND = 1000;

/** How long a snapshot is reused, as `PostgresQueueStats` reuses one. */
const SNAPSHOT_TTL_MS = 1000;

/**
 * The lag of an {@link InMemoryOutbox}, measured on an injected clock and reused for about a second,
 * as `PostgresQueueStats` measures the `outbox` table.
 */
export class InMemoryQueueStats implements QueueStats {
  readonly #outbox: InMemoryOutbox;

  readonly #clock: Clock;

  #cached: {
    takenAtMs: number;
    snapshot: QueueSnapshot;
  } | undefined;

  constructor(
    outbox: InMemoryOutbox,
    clock: Clock,
  ) {
    this.#outbox = outbox;
    this.#clock = clock;
  }

  /** {@inheritDoc QueueStats.snapshot} */
  snapshot(): Promise<QueueSnapshot> {
    const nowMs = this.#clock.now().getTime();

    if (
      this.#cached === undefined
      || nowMs - this.#cached.takenAtMs >= SNAPSHOT_TTL_MS
    ) {
      const due = this.#outbox.entries.filter((entry) => entry.availableAt.getTime() <= nowMs);
      const oldestMs = Math.min(...due.map((entry) => entry.availableAt.getTime()));

      this.#cached = {
        takenAtMs: nowMs,
        snapshot: {
          pending: due.length,
          oldestPendingAgeSeconds: due.length === 0 ? 0 : (nowMs - oldestMs) / MS_PER_SECOND,
        },
      };
    }

    return Promise.resolve(this.#cached.snapshot);
  }
}
