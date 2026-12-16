import { describe, expect, it, vi } from 'vitest';
import type { QueueIncident } from '../../../src/application/ports.js';
import type { LeasedDelivery, LeaseStore, SettleEntry } from '../../../src/infrastructure/lease-consumer.js';
import { consumeLeases, DELIVERY_VERDICTS } from '../../../src/infrastructure/lease-consumer.js';
import { FakeClock, ManualTimer } from '../../support/fakes.js';

const TIMING = {
  leaseMs: 30_000,
  pollIntervalMs: 1000,
  failureRetryDelayMs: 5000,
};

const LEASED: LeasedDelivery = {
  delivery: {
    messageId: 'msg-1',
    messageCreatedAt: new Date('2026-12-06T09:00:00.000Z'),
    partitionKey: 'acct-1',
    attempts: 0,
    leaseExpiresAt: new Date('2026-12-06T10:00:30.000Z'),
  },
  claimToken: 'token-1',
};

/** A store whose every operation succeeds and claims nothing, for a test to override one at a time. */
function storeWith(overrides: Partial<LeaseStore>): LeaseStore {
  return {
    claim: vi.fn().mockResolvedValue([]),
    settle: vi.fn((entries: readonly SettleEntry[]) => Promise.resolve(entries.map(() => true))),
    ...overrides,
  };
}

describe('consumeLeases', () => {
  it('claims nothing when the signal is aborted before it starts', async () => {
    const claim = vi.fn();
    const store = storeWith({ claim });

    const summary = await consumeLeases(
      {
        store,
        verdicts: DELIVERY_VERDICTS,
        clock: new FakeClock(),
        timer: new ManualTimer(),
        timing: TIMING,
      },
      vi.fn(),
      {
        concurrency: 1,
        signal: AbortSignal.abort(),
        shutdownDeadlineMs: 10_000,
      },
    );

    expect(summary).toEqual({
      acked: 0,
      retried: 0,
      released: 0,
      lostLeases: 0,
    });

    expect(claim).not.toHaveBeenCalled();
  });

  it('reports a claim that fails, waits for the poll interval and claims again', async () => {
    const failure = new Error('connection refused');
    const timer = new ManualTimer();
    const controller = new AbortController();
    const incidents: QueueIncident[] = [];

    const claim = vi.fn()
      .mockRejectedValueOnce(failure)
      .mockImplementation(() => {
        controller.abort();

        return Promise.resolve([]);
      });

    const summary = consumeLeases(
      {
        store: storeWith({ claim }),
        verdicts: DELIVERY_VERDICTS,
        clock: new FakeClock(),
        timer,
        timing: TIMING,
      },
      vi.fn(),
      {
        concurrency: 1,
        signal: controller.signal,
        shutdownDeadlineMs: 10_000,
        onIncident: (incident) => {
          incidents.push(incident);
        },
      },
    );

    await timer.waitingFor(TIMING.pollIntervalMs);
    timer.fire();
    await summary;

    expect(claim).toHaveBeenCalledTimes(2);

    expect(incidents).toEqual([
      {
        kind: 'store_failed',
        error: failure,
      },
    ]);
  });

  it('releases the rows of a claim that returns after the abort, without handling them', async () => {
    const controller = new AbortController();
    const handler = vi.fn();
    const settle = vi.fn().mockResolvedValue([true]);

    const summary = await consumeLeases(
      {
        store: storeWith({
          claim: () => {
            controller.abort();

            return Promise.resolve([LEASED]);
          },
          settle,
        }),
        verdicts: DELIVERY_VERDICTS,
        clock: new FakeClock(),
        timer: new ManualTimer(),
        timing: TIMING,
      },
      handler,
      {
        concurrency: 1,
        signal: controller.signal,
        shutdownDeadlineMs: 10_000,
      },
    );

    expect(handler).not.toHaveBeenCalled();

    expect(settle).toHaveBeenCalledWith([
      {
        leased: LEASED,
        verdict: { kind: 'release' },
      },
    ]);

    expect(summary.released).toBe(1);
  });

  it('reports a verdict the store fails to write, and counts nothing for it', async () => {
    const failure = new Error('connection reset');
    const controller = new AbortController();
    const incidents: QueueIncident[] = [];

    const summary = await consumeLeases(
      {
        store: storeWith({
          claim: vi.fn()
            .mockResolvedValueOnce([LEASED])
            .mockResolvedValue([]),
          settle: () => {
            controller.abort();

            return Promise.reject(failure);
          },
        }),
        verdicts: DELIVERY_VERDICTS,
        clock: new FakeClock(),
        timer: new ManualTimer(),
        timing: TIMING,
      },
      () => Promise.resolve([{ kind: 'ack' }]),
      {
        concurrency: 1,
        signal: controller.signal,
        shutdownDeadlineMs: 10_000,
        onIncident: (incident) => {
          incidents.push(incident);
        },
      },
    );

    expect(summary.acked).toBe(0);

    expect(incidents).toEqual([
      {
        kind: 'store_failed',
        error: failure,
      },
    ]);
  });
});
