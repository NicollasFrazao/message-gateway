import type { Clock, QueueSnapshot, QueueStats } from '../application/ports.js';
import type { Queryable } from './database.js';

/** How long one snapshot is reused, in milliseconds, so a burst of submissions costs one query. */
const SNAPSHOT_TTL_MS = 1000;

/**
 * Counts the due rows no consumer holds a lease on, and measures the oldest, served by the
 * `outbox_available_at` index. The age is measured against the database's `now()`, so the clock of
 * the API process never skews it.
 */
const SNAPSHOT_SQL = `
  SELECT count(*)::int AS pending,
         COALESCE(EXTRACT(EPOCH FROM now() - min(available_at)), 0)::float8 AS oldest_pending_age_seconds
    FROM outbox
   WHERE available_at <= now()
     AND (locked_until IS NULL OR locked_until <= now())`;

/** A snapshot being taken or taken, and when it was asked for, on the injected clock. */
interface CachedSnapshot {
  readonly takenAtMs: number;
  readonly snapshot: Promise<QueueSnapshot>;
}

/** The lag of the `outbox` table, reused for about a second. */
export class PostgresQueueStats implements QueueStats {
  readonly #pool: Queryable;

  readonly #clock: Clock;

  #cached: CachedSnapshot | undefined;

  /**
   * Creates stats that read the outbox through `pool`, with nothing cached yet.
   *
   * @param pool - Where the outbox is read.
   * @param clock - What the age of a cached snapshot is measured on.
   */
  constructor(
    pool: Queryable,
    clock: Clock,
  ) {
    this.#pool = pool;
    this.#clock = clock;
  }

  /**
   * {@inheritDoc QueueStats.snapshot}
   *
   * @remarks
   * The query in flight is what is cached, so concurrent requests share it. A query that fails is
   * forgotten, so the next request asks again rather than reusing the failure.
   */
  snapshot(): Promise<QueueSnapshot> {
    const nowMs = this.#clock.now().getTime();

    if (
      this.#cached !== undefined
      && nowMs - this.#cached.takenAtMs < SNAPSHOT_TTL_MS
    ) {
      return this.#cached.snapshot;
    }

    const snapshot = this.#read();

    this.#cached = {
      takenAtMs: nowMs,
      snapshot,
    };

    snapshot.catch(() => {
      if (this.#cached?.snapshot === snapshot) {
        this.#cached = undefined;
      }
    });

    return snapshot;
  }

  async #read(): Promise<QueueSnapshot> {
    const { rows } = await this.#pool.query<{
      pending: number;
      oldest_pending_age_seconds: number;
    }>(SNAPSHOT_SQL);

    const [row] = rows;

    return {
      pending: row?.pending ?? 0,
      oldestPendingAgeSeconds: row?.oldest_pending_age_seconds ?? 0,
    };
  }
}
