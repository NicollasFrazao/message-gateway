import { expect } from 'vitest';
import type {
  ClaimedDelivery,
  ConsumeSummary,
  DeliveryHandler,
  DeliveryVerdict,
  MessageQueue,
  QueueIncident,
} from '../../src/application/ports.js';
import type { LeaseTiming } from '../../src/infrastructure/lease-consumer.js';
import type { Deferred, FakeClock, ManualTimer } from '../support/fakes.js';
import { deferred, nextTurn } from '../support/fakes.js';
import type { ContractCase } from './contract-case.js';

/** The durations every queue under contract runs with: three distinct waits a test can tell apart. */
export const QUEUE_TIMING: LeaseTiming = {
  leaseMs: 30_000,
  pollIntervalMs: 1000,
  failureRetryDelayMs: 5000,
};

/** The shutdown deadline every case consumes with. */
const SHUTDOWN_DEADLINE_MS = 10_000;

/** An outbox row as the contract reads it back. */
interface QueueRow {
  readonly messageId: string;
  readonly attempts: number;
  readonly availableAt: Date;
  readonly isClaimed: boolean;
}

/** What the contract needs from each adapter's test file. */
export interface MessageQueueFixture {
  /** A new consumer on the store every queue of the case shares, on `clock` and `timer`, with {@link QUEUE_TIMING}. */
  newQueue: () => MessageQueue;
  clock: FakeClock;
  timer: ManualTimer;
  /** Adds `count` rows, due at the clock's now, the first one the earliest; gives their message ids in that order. */
  addDue: (count: number) => Promise<string[]>;
  /** Every row of the store. */
  rows: () => Promise<QueueRow[]>;
}

/** A consume running in the background, with what it reported. */
interface Consumer {
  readonly controller: AbortController;
  readonly incidents: QueueIncident[];
  readonly summary: Promise<ConsumeSummary>;
}

/** Starts consuming `queue` with `handler`, until the returned controller aborts. */
function startConsumer(
  queue: MessageQueue,
  handler: DeliveryHandler,
  concurrency: number,
): Consumer {
  const controller = new AbortController();
  const incidents: QueueIncident[] = [];

  return {
    controller,
    incidents,
    summary: queue.consume(
      handler,
      {
        concurrency,
        signal: controller.signal,
        shutdownDeadlineMs: SHUTDOWN_DEADLINE_MS,
        onIncident: (incident) => {
          incidents.push(incident);
        },
      },
    ),
  };
}

/** Aborts `consumer` and gives its summary. */
async function stop(consumer: Consumer): Promise<ConsumeSummary> {
  consumer.controller.abort();

  return consumer.summary;
}

/** The row of `messageId` among `rows`. */
function rowOf(
  rows: readonly QueueRow[],
  messageId: string | undefined,
): QueueRow | undefined {
  return rows.find((row) => row.messageId === messageId);
}

const ACK: DeliveryVerdict = { kind: 'ack' };

/** Orders text by code points, as a test compares sets of ids. */
function byText(
  left: string | undefined,
  right: string | undefined,
): number {
  return (left ?? '').localeCompare(right ?? '');
}

/** The behaviour every {@link MessageQueue} shares; each adapter's test file runs every case. */
export const messageQueueContract: readonly ContractCase<MessageQueueFixture>[] = [
  {
    name: 'four consumers with concurrency 8 handle each of 200 due rows exactly once',
    check: async ({
      newQueue,
      addDue,
      rows,
    }) => {
      const ids = await addDue(200);
      const handled: string[] = [];
      const allHandled = deferred<undefined>();

      const handler: DeliveryHandler = async (delivery) => {
        handled.push(delivery.messageId);
        await nextTurn();

        if (handled.length === ids.length) {
          allHandled.resolve(undefined);
        }

        return ACK;
      };

      const consumers = [
        1,
        2,
        3,
        4,
      ].map(() => startConsumer(
        newQueue(),
        handler,
        8,
      ));

      await allHandled.promise;

      const summaries = await Promise.all(consumers.map(stop));

      expect(handled.toSorted(byText)).toEqual(ids.toSorted(byText));
      expect(new Set(handled).size).toBe(200);

      expect(summaries.reduce(
        (
          sum,
          summary,
        ) => sum + summary.acked,
        0,
      )).toBe(200);

      expect(summaries.every((summary) => summary.lostLeases === 0)).toBe(true);
      expect(await rows()).toEqual([]);
    },
  },
  {
    name: 'claims a row a crashed consumer holds only once its lease expires, and fences the late ack as a lost lease',
    check: async ({
      newQueue,
      clock,
      timer,
      addDue,
      rows,
    }) => {
      const [id] = await addDue(1);
      const crashedHandler = deferred<DeliveryVerdict>();
      const crashedStarted = deferred<undefined>();

      // Concurrency 1: with its only slot taken, the crashed consumer never claims again.
      const crashed = startConsumer(
        newQueue(),
        () => {
          crashedStarted.resolve(undefined);

          return crashedHandler.promise;
        },
        1,
      );

      await crashedStarted.promise;

      const reclaimed: ClaimedDelivery[] = [];
      const reclaimedStarted = deferred<undefined>();

      const survivor = startConsumer(
        newQueue(),
        (delivery) => {
          reclaimed.push(delivery);
          reclaimedStarted.resolve(undefined);

          return Promise.resolve(ACK);
        },
        8,
      );

      await timer.waitingFor(QUEUE_TIMING.pollIntervalMs);
      clock.advance(QUEUE_TIMING.leaseMs - 1);
      timer.fire();
      await nextTurn();
      await timer.waitingFor(QUEUE_TIMING.pollIntervalMs);

      expect(reclaimed).toEqual([]);

      clock.advance(1);
      timer.fire();
      await reclaimedStarted.promise;

      expect(await stop(survivor)).toMatchObject({
        acked: 1,
        lostLeases: 0,
      });

      expect(reclaimed[0]?.messageId).toBe(id);
      expect(await rows()).toEqual([]);

      crashedHandler.resolve(ACK);
      await nextTurn();

      expect(await stop(crashed)).toEqual({
        acked: 0,
        retried: 0,
        released: 0,
        lostLeases: 1,
      });

      expect(crashed.incidents).toEqual([
        expect.objectContaining({
          kind: 'lost_lease',
          delivery: expect.objectContaining({ messageId: id }) as unknown,
        }),
      ]);
    },
  },
  {
    name: 'retry_later makes the row due at its time and counts a delivery; release makes it due at once and counts none',
    check: async ({
      newQueue,
      clock,
      addDue,
      rows,
    }) => {
      const [
        retriedId,
        releasedId,
      ] = await addDue(2);

      const retryAt = new Date(clock.now().getTime() + 60_000);
      const controller = new AbortController();
      const seen: string[] = [];

      // Both rows come in one claim; the second call stops the loop, so neither is claimed again.
      const summary = await newQueue().consume(
        (delivery) => {
          seen.push(delivery.messageId);

          if (seen.length === 2) {
            controller.abort();
          }

          return Promise.resolve(delivery.messageId === retriedId
            ? {
                kind: 'retry_later',
                at: retryAt,
              }
            : { kind: 'release' });
        },
        {
          concurrency: 8,
          signal: controller.signal,
          shutdownDeadlineMs: SHUTDOWN_DEADLINE_MS,
        },
      );

      expect(summary).toEqual({
        acked: 0,
        retried: 1,
        released: 1,
        lostLeases: 0,
      });

      const after = await rows();

      expect(rowOf(
        after,
        retriedId,
      )).toEqual({
        messageId: retriedId,
        attempts: 1,
        availableAt: retryAt,
        isClaimed: false,
      });

      expect(rowOf(
        after,
        releasedId,
      )).toMatchObject({
        attempts: 0,
        isClaimed: false,
      });

      expect(rowOf(
        after,
        releasedId,
      )?.availableAt.getTime()).toBeLessThanOrEqual(clock.now().getTime());
    },
  },
  {
    name: 'release with a time makes the row due then and counts no delivery, and the row is not claimed before it',
    check: async ({
      newQueue,
      clock,
      timer,
      addDue,
      rows,
    }) => {
      const [id] = await addDue(1);
      const releaseAt = new Date(clock.now().getTime() + 250);
      const claims: Date[] = [];
      const reclaimed = deferred<undefined>();

      const consumer = startConsumer(
        newQueue(),
        () => {
          claims.push(clock.now());

          if (claims.length === 1) {
            return Promise.resolve({
              kind: 'release',
              at: releaseAt,
            });
          }

          reclaimed.resolve(undefined);

          return Promise.resolve(ACK);
        },
        1,
      );

      await timer.waitingFor(QUEUE_TIMING.pollIntervalMs);

      expect(rowOf(
        await rows(),
        id,
      )).toEqual({
        messageId: id,
        attempts: 0,
        availableAt: releaseAt,
        isClaimed: false,
      });

      // Still before its time: a poll claims nothing.
      clock.advance(249);
      timer.fire();
      await nextTurn();
      await timer.waitingFor(QUEUE_TIMING.pollIntervalMs);

      expect(claims).toHaveLength(1);

      clock.advance(1);
      timer.fire();
      await reclaimed.promise;

      expect(await stop(consumer)).toEqual({
        acked: 1,
        retried: 0,
        released: 1,
        lostLeases: 0,
      });

      expect(claims.map((claim) => claim.getTime())).toEqual([
        releaseAt.getTime() - 250,
        releaseAt.getTime(),
      ]);
    },
  },
  {
    name: 'on abort, acks a handler that finishes before the deadline, releases an unfinished one, and claims nothing more',
    check: async ({
      newQueue,
      timer,
      addDue,
      rows,
    }) => {
      const [
        finishingId,
        unfinishedId,
      ] = await addDue(2);

      const verdicts = new Map<string, Deferred<DeliveryVerdict>>();
      const bothStarted = deferred<undefined>();
      const seen: string[] = [];

      const consumer = startConsumer(
        newQueue(),
        (delivery) => {
          const verdict = deferred<DeliveryVerdict>();

          seen.push(delivery.messageId);

          verdicts.set(
            delivery.messageId,
            verdict,
          );

          if (verdicts.size === 2) {
            bothStarted.resolve(undefined);
          }

          return verdict.promise;
        },
        8,
      );

      await bothStarted.promise;
      consumer.controller.abort();

      const [lateId] = await addDue(1);

      await timer.waitingFor(SHUTDOWN_DEADLINE_MS);
      verdicts.get(finishingId ?? '')?.resolve(ACK);
      await nextTurn();
      timer.fire();

      expect(await consumer.summary).toEqual({
        acked: 1,
        retried: 0,
        released: 1,
        lostLeases: 0,
      });

      verdicts.get(unfinishedId ?? '')?.resolve(ACK);
      await nextTurn();

      const after = await rows();

      expect(seen.toSorted(byText)).toEqual([
        finishingId,
        unfinishedId,
      ].toSorted(byText));

      expect(rowOf(
        after,
        finishingId,
      )).toBeUndefined();

      expect(rowOf(
        after,
        unfinishedId,
      )).toMatchObject({
        attempts: 0,
        isClaimed: false,
      });

      expect(rowOf(
        after,
        lateId,
      )).toMatchObject({ isClaimed: false });
    },
  },
  {
    name: 'retries the row of a handler that throws, reports it, and keeps the loop running',
    check: async ({
      newQueue,
      clock,
      timer,
      addDue,
      rows,
    }) => {
      const [failingId] = await addDue(1);
      const failure = new Error('handler crashed');
      const nextHandled = deferred<undefined>();
      const seen: string[] = [];

      const consumer = startConsumer(
        newQueue(),
        (delivery) => {
          seen.push(delivery.messageId);

          if (delivery.messageId === failingId) {
            return Promise.reject(failure);
          }

          nextHandled.resolve(undefined);

          return Promise.resolve(ACK);
        },
        8,
      );

      await timer.waitingFor(QUEUE_TIMING.pollIntervalMs);

      const [nextId] = await addDue(1);

      timer.fire();
      await nextHandled.promise;

      expect(await stop(consumer)).toEqual({
        acked: 1,
        retried: 1,
        released: 0,
        lostLeases: 0,
      });

      expect(seen).toEqual([
        failingId,
        nextId,
      ]);

      expect(consumer.incidents).toEqual([
        {
          kind: 'handler_failed',
          delivery: expect.objectContaining({ messageId: failingId }) as unknown,
          error: failure,
        },
      ]);

      expect(await rows()).toEqual([
        {
          messageId: failingId,
          attempts: 1,
          availableAt: new Date(clock.now().getTime() + QUEUE_TIMING.failureRetryDelayMs),
          isClaimed: false,
        },
      ]);
    },
  },
  {
    name: 'stats count the due rows no consumer holds',
    check: async ({
      newQueue,
      addDue,
    }) => {
      await addDue(3);

      const started = deferred<undefined>();
      const held = deferred<DeliveryVerdict>();

      const consumer = startConsumer(
        newQueue(),
        () => {
          started.resolve(undefined);

          return held.promise;
        },
        1,
      );

      await started.promise;

      const snapshot = await newQueue().stats();

      held.resolve(ACK);
      await stop(consumer);

      expect(snapshot.pending).toBe(2);
      expect(snapshot.oldestPendingAgeSeconds).toBeGreaterThanOrEqual(0);
    },
  },
];
