import { expect } from 'vitest';
import type {
  ClaimedWebhookDelivery,
  ConsumeSummary,
  QueueIncident,
  WebhookAttemptRecord,
  WebhookDeliveryBatchHandler,
  WebhookDeliveryQueue,
  WebhookDeliveryStatus,
  WebhookDeliveryVerdict,
  WebhookPayload,
} from '../../src/application/ports.js';
import type { Deferred, FakeClock, ManualTimer } from '../support/fakes.js';
import { deferred, nextTurn } from '../support/fakes.js';
import type { ContractCase } from './contract-case.js';
import { QUEUE_TIMING } from './message-queue.contract.js';

/** The shutdown deadline every case consumes with. */
const SHUTDOWN_DEADLINE_MS = 10_000;

/** A webhook delivery as the contract reads it back. */
interface WebhookDeliveryRow {
  readonly id: string;
  readonly status: WebhookDeliveryStatus;
  readonly attempts: number;
  readonly availableAt: Date;
  readonly lastStatusCode: number | null;
  readonly reason: string | null;
  readonly isClaimed: boolean;
}

/** An attempt as the contract reads it back. */
interface WebhookAttemptRow extends WebhookAttemptRecord {
  readonly deliveryId: string;
  readonly attempt: number;
}

/** What the contract needs from each adapter's test file. */
export interface WebhookDeliveryQueueFixture {
  /** A new consumer on the store every queue of the case shares, on `clock` and `timer`, with {@link QUEUE_TIMING}. */
  newQueue: () => WebhookDeliveryQueue;
  clock: FakeClock;
  timer: ManualTimer;
  /** Adds `count` pending deliveries of one webhook, due a millisecond apart up to the clock's now; gives their ids, earliest first. */
  addDue: (count: number) => Promise<string[]>;
  /** Adds one pending delivery due at the clock's now, with its own attempt limit and deadline, as a manual attempt sets them; gives its id. */
  addRenewed: (renewal: {
    attemptLimit: number;
    deadlineAt: Date;
  }) => Promise<string>;
  /** Deletes the webhook of the deliveries, which cancels every one still pending. */
  deleteWebhook: () => Promise<void>;
  /** Every delivery of the store. */
  rows: () => Promise<WebhookDeliveryRow[]>;
  /** Every recorded attempt, by delivery id and attempt number. */
  attempts: () => Promise<WebhookAttemptRow[]>;
}

/** The body of a `message.delivered` event `eventId` about message `messageId`, as every fixture stores it. */
export function deliveredPayload(
  eventId: string,
  messageId: string,
): WebhookPayload {
  return {
    id: eventId,
    event: 'message.delivered',
    created_at: '2026-12-06T09:59:00.000Z',
    data: {
      message: {
        id: messageId,
        status: 'delivered',
        channel: 'push',
        recipient: 'device-token',
        content: {
          title: 'Hi',
          body: 'Hello',
          data: {},
        },
        metadata: {},
        scheduled_at: null,
        attempts: 1,
        created_at: '2026-12-06T09:58:00.000Z',
        webhook_ids: null,
      },
    },
  };
}

/** A consume running in the background, with what it reported. */
interface Consumer {
  readonly controller: AbortController;
  readonly incidents: QueueIncident<ClaimedWebhookDelivery>[];
  readonly summary: Promise<ConsumeSummary>;
}

/** Starts consuming `queue` with `handler`, until the returned controller aborts. */
function startConsumer(
  queue: WebhookDeliveryQueue,
  handler: WebhookDeliveryBatchHandler,
  concurrency: number,
): Consumer {
  const controller = new AbortController();
  const incidents: QueueIncident<ClaimedWebhookDelivery>[] = [];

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

/** The row of `id` among `rows`. */
function rowOf(
  rows: readonly WebhookDeliveryRow[],
  id: string | undefined,
): WebhookDeliveryRow | undefined {
  return rows.find((row) => row.id === id);
}

/** An attempt that the receiver answered with `statusCode`, starting at `at`. */
function attemptAt(
  at: Date,
  statusCode: number | null,
  reason: string | null = null,
): WebhookAttemptRecord {
  return {
    at,
    statusCode,
    reason,
    durationMs: 42,
  };
}

/** The verdict of a delivery the receiver accepted at `at`. */
function deliveredAt(at: Date): WebhookDeliveryVerdict {
  return {
    kind: 'settle',
    status: 'delivered',
    lastStatusCode: 200,
    reason: null,
    attempt: attemptAt(
      at,
      200,
    ),
  };
}

/** Orders text by code points, as a test compares sets of ids. */
function byText(
  left: string,
  right: string,
): number {
  return left.localeCompare(right);
}

/** Orders attempts by delivery id, then number, as a test compares them. */
function byAttempt(
  left: WebhookAttemptRow,
  right: WebhookAttemptRow,
): number {
  return left.deliveryId.localeCompare(right.deliveryId) || left.attempt - right.attempt;
}

/** Consumes one claim of `newQueue()` with `handler`, aborting the loop as the batch arrives. */
async function consumeOnce(
  queue: WebhookDeliveryQueue,
  handler: WebhookDeliveryBatchHandler,
): Promise<ConsumeSummary> {
  const controller = new AbortController();

  return queue.consume(
    (deliveries) => {
      controller.abort();

      return handler(deliveries);
    },
    {
      concurrency: 8,
      signal: controller.signal,
      shutdownDeadlineMs: SHUTDOWN_DEADLINE_MS,
    },
  );
}

/** The behaviour every {@link WebhookDeliveryQueue} shares; each adapter's test file runs every case. */
export const webhookDeliveryQueueContract: readonly ContractCase<WebhookDeliveryQueueFixture>[] = [
  {
    name: 'four consumers with concurrency 8 deliver each of 100 due rows exactly once, recording one attempt each',
    check: async ({
      newQueue,
      clock,
      addDue,
      rows,
      attempts,
    }) => {
      const ids = await addDue(100);
      const handled: string[] = [];
      const allHandled = deferred<undefined>();

      const handler: WebhookDeliveryBatchHandler = async (deliveries) => {
        handled.push(...deliveries.map((delivery) => delivery.id));
        await nextTurn();

        if (handled.length === ids.length) {
          allHandled.resolve(undefined);
        }

        return deliveries.map(() => deliveredAt(clock.now()));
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
      expect(new Set(handled).size).toBe(100);

      expect(summaries.reduce(
        (
          sum,
          summary,
        ) => sum + summary.acked,
        0,
      )).toBe(100);

      expect(summaries.every((summary) => summary.lostLeases === 0)).toBe(true);

      const after = await rows();

      expect(after.every((row) => row.status === 'delivered'
        && row.attempts === 1
        && !row.isClaimed)).toBe(true);

      const recorded = await attempts();

      expect(recorded).toHaveLength(100);
      expect(recorded.every((attempt) => attempt.attempt === 1)).toBe(true);
    },
  },
  {
    name: 'claims a row a crashed consumer holds again once its lease expires, and fences the old token\'s verdict as a lost lease that records nothing',
    check: async ({
      newQueue,
      clock,
      timer,
      addDue,
      rows,
      attempts,
    }) => {
      const [id] = await addDue(1);
      const crashedHandler = deferred<readonly WebhookDeliveryVerdict[]>();
      const crashedStarted = deferred<undefined>();

      const crashed = startConsumer(
        newQueue(),
        () => {
          crashedStarted.resolve(undefined);

          return crashedHandler.promise;
        },
        1,
      );

      await crashedStarted.promise;

      const reclaimedStarted = deferred<undefined>();
      const reclaimed: ClaimedWebhookDelivery[] = [];

      const survivor = startConsumer(
        newQueue(),
        (deliveries) => {
          reclaimed.push(...deliveries);
          reclaimedStarted.resolve(undefined);

          return Promise.resolve(deliveries.map(() => deliveredAt(clock.now())));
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

      expect(reclaimed[0]?.id).toBe(id);

      crashedHandler.resolve([
        {
          kind: 'settle',
          status: 'failed',
          lastStatusCode: 500,
          reason: 'http_500',
          attempt: attemptAt(
            clock.now(),
            500,
            'http_500',
          ),
        },
      ]);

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
          delivery: expect.objectContaining({ id }) as unknown,
        }),
      ]);

      expect(rowOf(
        await rows(),
        id,
      )).toMatchObject({
        status: 'delivered',
        attempts: 1,
        lastStatusCode: 200,
      });

      expect(await attempts()).toEqual([
        expect.objectContaining({
          deliveryId: id,
          attempt: 1,
          statusCode: 200,
        }),
      ]);
    },
  },
  {
    name: 'hands the claim to the handler with what each delivery carries, earliest first',
    check: async ({
      newQueue,
      clock,
      addDue,
    }) => {
      const ids = await addDue(3);
      const batches: ClaimedWebhookDelivery[][] = [];

      await consumeOnce(
        newQueue(),
        (deliveries) => {
          batches.push([...deliveries]);

          return Promise.resolve(deliveries.map((): WebhookDeliveryVerdict => ({ kind: 'release' })));
        },
      );

      expect(batches.map((batch) => batch.map((delivery) => delivery.id))).toEqual([ids]);

      expect(batches[0]?.[0]).toEqual({
        id: ids[0],
        webhookId: expect.any(String) as unknown,
        accountId: expect.any(String) as unknown,
        eventId: expect.any(String) as unknown,
        eventType: 'message.delivered',
        payload: expect.objectContaining({ event: 'message.delivered' }) as unknown,
        attempts: 0,
        createdAt: expect.any(Date) as unknown,
        attemptLimit: null,
        deadlineAt: null,
        leaseExpiresAt: new Date(clock.now().getTime() + QUEUE_TIMING.leaseMs),
      });
    },
  },
  {
    name: 'hands the handler the attempt limit and the deadline a delivery holds of its own',
    check: async ({
      newQueue,
      clock,
      addRenewed,
    }) => {
      const deadlineAt = new Date(clock.now().getTime() + 86_400_000);

      const id = await addRenewed({
        attemptLimit: 11,
        deadlineAt,
      });

      const claimed: ClaimedWebhookDelivery[] = [];

      await consumeOnce(
        newQueue(),
        (deliveries) => {
          claimed.push(...deliveries);

          return Promise.resolve(deliveries.map((): WebhookDeliveryVerdict => ({ kind: 'release' })));
        },
      );

      expect(claimed).toEqual([
        expect.objectContaining({
          id,
          attemptLimit: 11,
          deadlineAt,
        }),
      ]);
    },
  },
  {
    name: 'settles delivered, failed and cancelled with their status, last status code and reason, and records each attempt made',
    check: async ({
      newQueue,
      clock,
      addDue,
      rows,
      attempts,
    }) => {
      const [
        deliveredId,
        failedId,
        cancelledId,
      ] = await addDue(3);

      const at = clock.now();

      const verdicts: Record<string, WebhookDeliveryVerdict> = {
        [deliveredId ?? '']: deliveredAt(at),
        [failedId ?? '']: {
          kind: 'settle',
          status: 'failed',
          lastStatusCode: 410,
          reason: 'http_410',
          attempt: attemptAt(
            at,
            410,
            'http_410',
          ),
        },
        [cancelledId ?? '']: {
          kind: 'settle',
          status: 'cancelled',
          lastStatusCode: null,
          reason: 'webhook_disabled',
        },
      };

      const summary = await consumeOnce(
        newQueue(),
        (deliveries) => Promise.resolve(deliveries.map((delivery) => verdicts[delivery.id] ?? { kind: 'release' })),
      );

      expect(summary).toEqual({
        acked: 3,
        retried: 0,
        released: 0,
        lostLeases: 0,
      });

      const after = await rows();

      expect(rowOf(
        after,
        deliveredId,
      )).toMatchObject({
        status: 'delivered',
        attempts: 1,
        lastStatusCode: 200,
        reason: null,
        isClaimed: false,
      });

      expect(rowOf(
        after,
        failedId,
      )).toMatchObject({
        status: 'failed',
        attempts: 1,
        lastStatusCode: 410,
        reason: 'http_410',
        isClaimed: false,
      });

      expect(rowOf(
        after,
        cancelledId,
      )).toMatchObject({
        status: 'cancelled',
        attempts: 0,
        lastStatusCode: null,
        reason: 'webhook_disabled',
        isClaimed: false,
      });

      expect((await attempts()).toSorted(byAttempt)).toEqual([
        {
          deliveryId: deliveredId ?? '',
          attempt: 1,
          at,
          statusCode: 200,
          reason: null,
          durationMs: 42,
        },
        {
          deliveryId: failedId ?? '',
          attempt: 1,
          at,
          statusCode: 410,
          reason: 'http_410',
          durationMs: 42,
        },
      ].toSorted(byAttempt));
    },
  },
  {
    name: 'retry_later makes the row due at its time, counts and records the attempt; release changes neither',
    check: async ({
      newQueue,
      clock,
      addDue,
      rows,
      attempts,
    }) => {
      const [
        retriedId,
        releasedId,
        releasedLaterId,
      ] = await addDue(3);

      const at = clock.now();
      const retryAt = new Date(at.getTime() + 60_000);
      const releaseAt = new Date(at.getTime() + 5000);

      const verdicts: Record<string, WebhookDeliveryVerdict> = {
        [retriedId ?? '']: {
          kind: 'retry_later',
          at: retryAt,
          lastStatusCode: null,
          reason: 'timeout',
          attempt: attemptAt(
            at,
            null,
            'timeout',
          ),
        },
        [releasedLaterId ?? '']: {
          kind: 'release',
          at: releaseAt,
        },
      };

      const before = await rows();

      const summary = await consumeOnce(
        newQueue(),
        (deliveries) => Promise.resolve(deliveries.map((delivery) => verdicts[delivery.id] ?? { kind: 'release' })),
      );

      expect(summary).toEqual({
        acked: 0,
        retried: 1,
        released: 2,
        lostLeases: 0,
      });

      const after = await rows();

      expect(rowOf(
        after,
        retriedId,
      )).toEqual({
        id: retriedId,
        status: 'pending',
        attempts: 1,
        availableAt: retryAt,
        lastStatusCode: null,
        reason: 'timeout',
        isClaimed: false,
      });

      expect(rowOf(
        after,
        releasedId,
      )).toEqual(rowOf(
        before,
        releasedId,
      ));

      expect(rowOf(
        after,
        releasedLaterId,
      )).toEqual({
        ...rowOf(
          before,
          releasedLaterId,
        ),
        availableAt: releaseAt,
      });

      expect(await attempts()).toEqual([
        {
          deliveryId: retriedId,
          attempt: 1,
          at,
          statusCode: null,
          reason: 'timeout',
          durationMs: 42,
        },
      ]);

      clock.advance(60_000);

      const retried: ClaimedWebhookDelivery[] = [];

      await consumeOnce(
        newQueue(),
        (deliveries) => {
          retried.push(...deliveries);

          return Promise.resolve(deliveries.map((delivery) => (delivery.id === retriedId
            ? deliveredAt(clock.now())
            : { kind: 'release' as const })));
        },
      );

      expect(retried.find((delivery) => delivery.id === retriedId)?.attempts).toBe(1);

      const retriedAttempts = (await attempts()).filter((attempt) => attempt.deliveryId === retriedId);

      expect(retriedAttempts.map((attempt) => attempt.attempt)).toEqual([
        1,
        2,
      ]);
    },
  },
  {
    name: 'a row a webhook delete cancels while it is claimed stays cancelled, and its verdict is a lost lease that records nothing',
    check: async ({
      newQueue,
      clock,
      addDue,
      deleteWebhook,
      rows,
      attempts,
    }) => {
      const [id] = await addDue(1);
      const verdict = deferred<readonly WebhookDeliveryVerdict[]>();
      const started = deferred<undefined>();

      const consumer = startConsumer(
        newQueue(),
        () => {
          started.resolve(undefined);

          return verdict.promise;
        },
        1,
      );

      await started.promise;
      await deleteWebhook();
      verdict.resolve([deliveredAt(clock.now())]);
      await nextTurn();

      expect(await stop(consumer)).toEqual({
        acked: 0,
        retried: 0,
        released: 0,
        lostLeases: 1,
      });

      expect(consumer.incidents).toEqual([
        expect.objectContaining({
          kind: 'lost_lease',
          delivery: expect.objectContaining({ id }) as unknown,
        }),
      ]);

      expect(rowOf(
        await rows(),
        id,
      )).toMatchObject({
        status: 'cancelled',
        attempts: 0,
        reason: 'webhook_deleted',
      });

      expect(await attempts()).toEqual([]);
    },
  },
  {
    name: 'never claims a settled row again, even past its lease',
    check: async ({
      newQueue,
      clock,
      timer,
      addDue,
    }) => {
      await addDue(2);

      await consumeOnce(
        newQueue(),
        (deliveries) => Promise.resolve(deliveries.map(() => deliveredAt(clock.now()))),
      );

      clock.advance(QUEUE_TIMING.leaseMs * 2);

      const handled: string[] = [];

      const consumer = startConsumer(
        newQueue(),
        (deliveries) => {
          handled.push(...deliveries.map((delivery) => delivery.id));

          return Promise.resolve(deliveries.map(() => deliveredAt(clock.now())));
        },
        8,
      );

      await timer.waitingFor(QUEUE_TIMING.pollIntervalMs);
      timer.fire();
      await nextTurn();
      await timer.waitingFor(QUEUE_TIMING.pollIntervalMs);

      expect(await stop(consumer)).toEqual({
        acked: 0,
        retried: 0,
        released: 0,
        lostLeases: 0,
      });

      expect(handled).toEqual([]);
    },
  },
  {
    name: 'on abort, settles a batch that finishes before the deadline and releases a batch still running whole, recording nothing for it',
    check: async ({
      newQueue,
      clock,
      timer,
      addDue,
      rows,
      attempts,
    }) => {
      const [finishingId] = await addDue(1);
      const verdicts: Deferred<readonly WebhookDeliveryVerdict[]>[] = [];

      const started = [
        deferred<undefined>(),
        deferred<undefined>(),
      ];

      const consumer = startConsumer(
        newQueue(),
        () => {
          const verdict = deferred<readonly WebhookDeliveryVerdict[]>();

          started[verdicts.length]?.resolve(undefined);
          verdicts.push(verdict);

          return verdict.promise;
        },
        8,
      );

      await started[0]?.promise;

      const unfinishedIds = await addDue(2);

      await timer.waitingFor(QUEUE_TIMING.pollIntervalMs);
      timer.fire();
      await started[1]?.promise;
      consumer.controller.abort();

      await timer.waitingFor(SHUTDOWN_DEADLINE_MS);
      verdicts[0]?.resolve([deliveredAt(clock.now())]);
      await nextTurn();
      timer.fire();

      expect(await consumer.summary).toEqual({
        acked: 1,
        retried: 0,
        released: 2,
        lostLeases: 0,
      });

      verdicts[1]?.resolve([
        deliveredAt(clock.now()),
        deliveredAt(clock.now()),
      ]);

      await nextTurn();

      const after = await rows();

      expect(rowOf(
        after,
        finishingId,
      )).toMatchObject({ status: 'delivered' });

      for (const unfinishedId of unfinishedIds) {
        expect(rowOf(
          after,
          unfinishedId,
        )).toMatchObject({
          status: 'pending',
          attempts: 0,
          isClaimed: false,
        });
      }

      expect((await attempts()).map((attempt) => attempt.deliveryId)).toEqual([finishingId]);
    },
  },
  {
    name: 'releases every row of a batch whose handler throws to the failure delay, records no attempt, and reports each one',
    check: async ({
      newQueue,
      clock,
      addDue,
      rows,
      attempts,
    }) => {
      const ids = await addDue(2);
      const error = new Error('handler crashed');
      const controller = new AbortController();
      const incidents: QueueIncident<ClaimedWebhookDelivery>[] = [];

      const summary = await newQueue().consume(
        () => {
          controller.abort();

          return Promise.reject(error);
        },
        {
          concurrency: 8,
          signal: controller.signal,
          shutdownDeadlineMs: SHUTDOWN_DEADLINE_MS,
          onIncident: (incident) => {
            incidents.push(incident);
          },
        },
      );

      expect(summary).toEqual({
        acked: 0,
        retried: 0,
        released: 2,
        lostLeases: 0,
      });

      expect(incidents.map((incident) => incident.kind)).toEqual([
        'handler_failed',
        'handler_failed',
      ]);

      const after = await rows();

      for (const id of ids) {
        expect(rowOf(
          after,
          id,
        )).toMatchObject({
          status: 'pending',
          attempts: 0,
          availableAt: new Date(clock.now().getTime() + QUEUE_TIMING.failureRetryDelayMs),
          isClaimed: false,
        });
      }

      expect(await attempts()).toEqual([]);
    },
  },
];
