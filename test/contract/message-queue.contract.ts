import { expect } from 'vitest';
import type {
  ClaimedDelivery,
  ConsumeSummary,
  DeliveryBatchHandler,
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

/** A batch handler that runs `handler` for each delivery of the batch at once; a throw fails the batch. */
function eachOf(handler: DeliveryHandler): DeliveryBatchHandler {
  return async (deliveries) => Promise.all(deliveries.map(handler));
}

/** Starts consuming `queue` with `handler`, until the returned controller aborts. */
function startConsumer(
  queue: MessageQueue,
  handler: DeliveryBatchHandler,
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
        eachOf(handler),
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
        eachOf(() => {
          crashedStarted.resolve(undefined);

          return crashedHandler.promise;
        }),
        1,
      );

      await crashedStarted.promise;

      const reclaimed: ClaimedDelivery[] = [];
      const reclaimedStarted = deferred<undefined>();

      const survivor = startConsumer(
        newQueue(),
        eachOf((delivery) => {
          reclaimed.push(delivery);
          reclaimedStarted.resolve(undefined);

          return Promise.resolve(ACK);
        }),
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
    name: 'hands a claim\'s rows to the handler as one batch and applies each verdict to its own row',
    check: async ({
      newQueue,
      clock,
      addDue,
      rows,
    }) => {
      const [
        ackedId,
        retriedId,
        releasedId,
      ] = await addDue(3);

      const retryAt = new Date(clock.now().getTime() + 60_000);
      const controller = new AbortController();
      const batches: string[][] = [];

      // The three rows come in one claim; the call stops the loop, so none is claimed again.
      const summary = await newQueue().consume(
        (deliveries) => {
          batches.push(deliveries.map((delivery) => delivery.messageId));
          controller.abort();

          return Promise.resolve(deliveries.map((delivery): DeliveryVerdict => {
            if (delivery.messageId === ackedId) {
              return ACK;
            }

            return delivery.messageId === retriedId
              ? {
                  kind: 'retry_later',
                  at: retryAt,
                }
              : { kind: 'release' };
          }));
        },
        {
          concurrency: 8,
          signal: controller.signal,
          shutdownDeadlineMs: SHUTDOWN_DEADLINE_MS,
        },
      );

      expect(batches).toEqual([
        [
          ackedId,
          retriedId,
          releasedId,
        ],
      ]);

      expect(summary).toEqual({
        acked: 1,
        retried: 1,
        released: 1,
        lostLeases: 0,
      });

      const after = await rows();

      expect(rowOf(
        after,
        ackedId,
      )).toBeUndefined();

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
    name: 'in a batch where one row lost its claim, counts only that row as a lost lease and applies the others',
    check: async ({
      newQueue,
      clock,
      addDue,
      rows,
    }) => {
      const [
        stolenId,
        retriedId,
        releasedId,
      ] = await addDue(3);

      const held = deferred<readonly DeliveryVerdict[]>();
      const heldStarted = deferred<undefined>();

      const holder = startConsumer(
        newQueue(),
        () => {
          heldStarted.resolve(undefined);

          return held.promise;
        },
        3,
      );

      await heldStarted.promise;

      // Past the lease, another consumer takes the earliest row alone, acks it and stops.
      clock.advance(QUEUE_TIMING.leaseMs);

      const thiefController = new AbortController();

      const thief = await newQueue().consume(
        (deliveries) => {
          thiefController.abort();

          return Promise.resolve(deliveries.map(() => ACK));
        },
        {
          concurrency: 1,
          signal: thiefController.signal,
          shutdownDeadlineMs: SHUTDOWN_DEADLINE_MS,
        },
      );

      expect(thief.acked).toBe(1);

      const retryAt = new Date(clock.now().getTime() + 60_000);

      // Stopped first, so the released row is not claimed again once the batch is settled.
      holder.controller.abort();

      held.resolve([
        ACK,
        {
          kind: 'retry_later',
          at: retryAt,
        },
        { kind: 'release' },
      ]);

      await nextTurn();

      expect(await stop(holder)).toEqual({
        acked: 0,
        retried: 1,
        released: 1,
        lostLeases: 1,
      });

      expect(holder.incidents).toEqual([
        {
          kind: 'lost_lease',
          delivery: expect.objectContaining({ messageId: stolenId }) as unknown,
        },
      ]);

      const after = await rows();

      expect(rowOf(
        after,
        stolenId,
      )).toBeUndefined();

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
        eachOf(() => {
          claims.push(clock.now());

          if (claims.length === 1) {
            return Promise.resolve({
              kind: 'release',
              at: releaseAt,
            });
          }

          reclaimed.resolve(undefined);

          return Promise.resolve(ACK);
        }),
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
    name: 'on abort, acks a batch that finishes before the deadline, releases a batch still running whole, ignores its late verdicts, and claims nothing more',
    check: async ({
      newQueue,
      timer,
      addDue,
      rows,
    }) => {
      const [finishingId] = await addDue(1);
      const verdicts: Deferred<readonly DeliveryVerdict[]>[] = [];
      const batches: string[][] = [];

      const started = [
        deferred<undefined>(),
        deferred<undefined>(),
      ];

      const consumer = startConsumer(
        newQueue(),
        (deliveries) => {
          const verdict = deferred<readonly DeliveryVerdict[]>();

          started[batches.length]?.resolve(undefined);
          batches.push(deliveries.map((delivery) => delivery.messageId));
          verdicts.push(verdict);

          return verdict.promise;
        },
        8,
      );

      await started[0]?.promise;

      // Due after the first claim: the next poll claims both as a second batch.
      const unfinishedIds = await addDue(2);

      await timer.waitingFor(QUEUE_TIMING.pollIntervalMs);
      timer.fire();
      await started[1]?.promise;
      consumer.controller.abort();

      const [lateId] = await addDue(1);

      await timer.waitingFor(SHUTDOWN_DEADLINE_MS);
      verdicts[0]?.resolve([ACK]);
      await nextTurn();
      timer.fire();

      expect(await consumer.summary).toEqual({
        acked: 1,
        retried: 0,
        released: 2,
        lostLeases: 0,
      });

      verdicts[1]?.resolve([
        ACK,
        ACK,
      ]);

      await nextTurn();

      const after = await rows();

      expect(batches).toEqual([
        [finishingId],
        unfinishedIds,
      ]);

      expect(rowOf(
        after,
        finishingId,
      )).toBeUndefined();

      for (const unfinishedId of unfinishedIds) {
        expect(rowOf(
          after,
          unfinishedId,
        )).toMatchObject({
          attempts: 0,
          isClaimed: false,
        });
      }

      expect(rowOf(
        after,
        lateId,
      )).toMatchObject({ isClaimed: false });

      expect(consumer.incidents).toEqual([]);
    },
  },
  ...[
    {
      failure: 'throws',
      fail: (error: Error) => Promise.reject(error),
    },
    {
      failure: 'returns a result of the wrong length',
      fail: () => Promise.resolve([ACK]),
    },
  ].map(({
    failure,
    fail,
  }): ContractCase<MessageQueueFixture> => ({
    name: `retries every row of a batch whose handler ${failure}, reports each one, and keeps the loop running`,
    check: async ({
      newQueue,
      clock,
      timer,
      addDue,
      rows,
    }) => {
      const failingIds = await addDue(2);
      const error = new Error('handler crashed');
      const nextHandled = deferred<undefined>();
      const batches: string[][] = [];

      const consumer = startConsumer(
        newQueue(),
        (deliveries) => {
          batches.push(deliveries.map((delivery) => delivery.messageId));

          if (batches.length === 1) {
            return fail(error);
          }

          nextHandled.resolve(undefined);

          return Promise.resolve(deliveries.map(() => ACK));
        },
        8,
      );

      await timer.waitingFor(QUEUE_TIMING.pollIntervalMs);

      const [nextId] = await addDue(1);

      timer.fire();
      await nextHandled.promise;

      expect(await stop(consumer)).toEqual({
        acked: 1,
        retried: 2,
        released: 0,
        lostLeases: 0,
      });

      expect(batches).toEqual([
        failingIds,
        [nextId],
      ]);

      expect(consumer.incidents).toEqual(failingIds.map((failingId) => ({
        kind: 'handler_failed',
        delivery: expect.objectContaining({ messageId: failingId }) as unknown,
        error: failure === 'throws' ? error : expect.any(Error) as unknown,
      })));

      const retryAt = new Date(clock.now().getTime() + QUEUE_TIMING.failureRetryDelayMs);

      expect((await rows()).toSorted((
        left,
        right,
      ) => byText(
        left.messageId,
        right.messageId,
      ))).toEqual(failingIds.toSorted(byText).map((failingId) => ({
        messageId: failingId,
        attempts: 1,
        availableAt: retryAt,
        isClaimed: false,
      })));
    },
  })),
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
        eachOf(() => {
          started.resolve(undefined);

          return held.promise;
        }),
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
