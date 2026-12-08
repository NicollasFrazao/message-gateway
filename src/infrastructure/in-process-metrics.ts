import type { Metrics } from '../application/ports.js';

/**
 * Counters kept in the memory of this process.
 *
 * @remarks
 * Each replica counts on its own and loses its counts when it stops. Nothing exposes them yet (TD-11
 * in tech-debt.md): they are the seam an exporter, such as a Prometheus endpoint, reads later.
 */
export class InProcessMetrics implements Metrics {
  readonly #counters = new Map<string, number>();

  /** {@inheritDoc Metrics.increment} */
  increment(name: string): void {
    this.#counters.set(
      name,
      this.count(name) + 1,
    );
  }

  /** Counts how many times `name` was incremented since the process started. */
  count(name: string): number {
    return this.#counters.get(name) ?? 0;
  }
}
