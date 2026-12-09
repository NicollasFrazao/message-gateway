import { describe, expect, it } from 'vitest';
import { deliverEach } from '../../../src/application/deliver-batch.js';
import type { ClaimedDelivery, DeliveryVerdict } from '../../../src/application/ports.js';
import type { Deferred } from '../../support/fakes.js';
import { deferred, FakeClock } from '../../support/fakes.js';

/** A claimed delivery of the message `messageId`. */
function claimed(messageId: string): ClaimedDelivery {
  return {
    messageId,
    messageCreatedAt: new Date('2026-12-06T09:00:00.000Z'),
    partitionKey: 'acct-1',
    attempts: 0,
    leaseExpiresAt: new Date('2026-12-06T10:00:30.000Z'),
  };
}

describe('deliverEach', () => {
  it('runs every delivery of the batch at once and gives their verdicts in the batch\'s order', async () => {
    const pending = new Map<string, Deferred<DeliveryVerdict>>();

    const handle = deliverEach(
      (delivery) => {
        const verdict = deferred<DeliveryVerdict>();

        pending.set(
          delivery.messageId,
          verdict,
        );

        return verdict.promise;
      },
      {
        clock: new FakeClock(),
        failureRetryDelayMs: 5000,
        onDeliveryFailed: () => undefined,
      },
    );

    const verdicts = handle([
      claimed('msg-1'),
      claimed('msg-2'),
    ]);

    await Promise.resolve();

    expect([...pending.keys()]).toEqual([
      'msg-1',
      'msg-2',
    ]);

    pending.get('msg-2')?.resolve({ kind: 'release' });
    pending.get('msg-1')?.resolve({ kind: 'ack' });

    expect(await verdicts).toEqual([
      { kind: 'ack' },
      { kind: 'release' },
    ]);
  });

  it('retries a delivery that throws alone, reports it, and keeps the verdicts of the others', async () => {
    const clock = new FakeClock();
    const failure = new Error('database unreachable');
    const failed: [ClaimedDelivery, unknown][] = [];

    const handle = deliverEach(
      (delivery) => delivery.messageId === 'msg-2'
        ? Promise.reject(failure)
        : Promise.resolve({ kind: 'ack' }),
      {
        clock,
        failureRetryDelayMs: 5000,
        onDeliveryFailed: (
          delivery,
          error,
        ) => {
          failed.push([
            delivery,
            error,
          ]);
        },
      },
    );

    expect(await handle([
      claimed('msg-1'),
      claimed('msg-2'),
      claimed('msg-3'),
    ])).toEqual([
      { kind: 'ack' },
      {
        kind: 'retry_later',
        at: new Date(clock.now().getTime() + 5000),
      },
      { kind: 'ack' },
    ]);

    expect(failed).toEqual([
      [
        claimed('msg-2'),
        failure,
      ],
    ]);
  });
});
