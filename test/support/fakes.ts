import { createHash } from 'node:crypto';
import type {
  Clock,
  IdGenerator,
  KeyGenerator,
  Metrics,
  Timer,
  WebhookDestinationGuard,
  WebhookDestinationVerdict,
} from '../../src/application/ports.js';
import type { WebhookFanOutDependencies, WebhookSkip } from '../../src/application/webhook-fan-out.js';

/** A clock that stands still until a test moves it. */
export class FakeClock implements Clock {
  #now: number;

  constructor(start = new Date('2026-12-06T10:00:00.000Z')) {
    this.#now = start.getTime();
  }

  /** The time the clock was set to. */
  now(): Date {
    return new Date(this.#now);
  }

  /** Moves the clock forward. */
  advance(milliseconds: number): void {
    this.#now += milliseconds;
  }
}

/** Ids `<prefix>-1`, `<prefix>-2`, … in order. */
export function sequentialIds(prefix = 'id'): IdGenerator {
  let count = 0;

  return {
    next: () => {
      count += 1;

      return `${prefix}-${count}`;
    },
  };
}

/** Secrets of 43 base64url characters that differ by a counter, hashed with real SHA-256. */
export function predictableKeys(): KeyGenerator {
  let count = 0;

  return {
    randomSecret: () => {
      count += 1;

      return String(count).padStart(
        43,
        'A',
      );
    },
    sha256: (text) => createHash('sha256').update(text).digest(),
  };
}

/** A well-formed API key that no repository holds. */
export const UNKNOWN_API_KEY = `mgw_${'Z'.repeat(43)}`;

/** A pending {@link ManualTimer.wait}. */
interface PendingWait {
  readonly ms: number;
  readonly resolve: () => void;
}

/**
 * A timer whose waits end only when a test fires them, or when their signal aborts; nothing sleeps.
 */
export class ManualTimer implements Timer {
  readonly #pending = new Set<PendingWait>();

  readonly #watchers = new Set<() => void>();

  /** Registers a wait that {@link ManualTimer.fire} ends, or its signal does. */
  wait(
    ms: number,
    signal?: AbortSignal,
  ): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted === true) {
        resolve();

        return;
      }

      const pending: PendingWait = {
        ms,
        resolve: () => {
          this.#pending.delete(pending);
          resolve();
        },
      };

      this.#pending.add(pending);

      signal?.addEventListener(
        'abort',
        pending.resolve,
        { once: true },
      );

      for (const watcher of this.#watchers) {
        watcher();
      }
    });
  }

  /** The durations of the waits not ended yet. */
  get pending(): number[] {
    return [...this.#pending].map((wait) => wait.ms);
  }

  /** Ends every pending wait. */
  fire(): void {
    for (const wait of [...this.#pending]) {
      wait.resolve();
    }
  }

  /** Resolves once some pending wait lasts `ms`, such as an idle poll or a shutdown deadline. */
  async waitingFor(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const check = (): void => {
        if (this.pending.includes(ms)) {
          this.#watchers.delete(check);
          resolve();
        }
      };

      this.#watchers.add(check);
      check();
    });
  }
}

/** Resolves after everything already queued to run has run, promise callbacks and I/O callbacks alike. */
export async function nextTurn(): Promise<void> {
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** A promise and the functions that settle it, for a test to decide when a handler returns. */
export interface Deferred<Value> {
  readonly promise: Promise<Value>;
  readonly resolve: (value: Value) => void;
}

/** Creates a {@link Deferred} not settled yet. */
export function deferred<Value>(): Deferred<Value> {
  let resolve: (value: Value) => void = () => undefined;

  const promise = new Promise<Value>((settle) => {
    resolve = settle;
  });

  return {
    promise,
    resolve,
  };
}

/**
 * A destination guard that answers from a table of hosts, `allowed` for any other, without resolving
 * anything.
 */
export function fakeDestinationGuard(
  verdicts: Readonly<Record<string, WebhookDestinationVerdict>> = {},
): WebhookDestinationGuard {
  return {
    check: (url) => Promise.resolve(verdicts[new URL(url).hostname] ?? 'allowed'),
  };
}

/** Metrics that remember how often each name was counted. */
export class RecordingMetrics implements Metrics {
  readonly #counts = new Map<string, number>();

  /** Counts `name` once more. */
  increment(name: string): void {
    this.#counts.set(
      name,
      this.count(name) + 1,
    );
  }

  /** How often `name` was counted, 0 when never. */
  count(name: string): number {
    return this.#counts.get(name) ?? 0;
  }
}

/** What writing webhook deliveries needs in a test, with the metrics and the skips kept for its checks. */
export interface TestWebhookFanOut extends WebhookFanOutDependencies {
  readonly metrics: RecordingMetrics;
  /** Every skip reported, in order. */
  readonly skips: WebhookSkip[];
}

/** Builds the webhook fan-out dependencies of a test: ids `<prefix>-1`, `<prefix>-2`, …, recording metrics, and the skips kept. */
export function testWebhookFanOut(prefix = 'evt'): TestWebhookFanOut {
  const skips: WebhookSkip[] = [];

  return {
    ids: sequentialIds(prefix),
    metrics: new RecordingMetrics(),
    skips,
    onWebhookSkipped: (skip) => {
      skips.push(skip);
    },
  };
}
