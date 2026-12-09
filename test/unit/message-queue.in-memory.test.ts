import { randomUUID } from 'node:crypto';
import { describe, it } from 'vitest';
import { messageQueueContract, QUEUE_TIMING } from '../contract/message-queue.contract.js';
import { FakeClock, ManualTimer } from '../support/fakes.js';
import { InMemoryMessageQueue } from '../support/in-memory-message-queue.js';
import { InMemoryOutbox } from '../support/in-memory-submission.js';

describe('MessageQueue in memory', () => {
  it.each(messageQueueContract)('$name', async ({ check }) => {
    const outbox = new InMemoryOutbox();
    const clock = new FakeClock();
    const timer = new ManualTimer();

    await check({
      newQueue: () => new InMemoryMessageQueue(
        outbox,
        {
          ...QUEUE_TIMING,
          clock,
          timer,
        },
      ),
      clock,
      timer,
      addDue: async (count) => {
        const nowMs = clock.now().getTime();
        const ids: string[] = [];

        for (let step = 1; step <= count; step += 1) {
          const messageId = `msg-${randomUUID()}`;

          ids.push(messageId);

          await outbox.add({
            messageId,
            messageCreatedAt: clock.now(),
            partitionKey: 'acct-queue',
            availableAt: new Date(nowMs - (count - step)),
          });
        }

        return ids;
      },
      rows: () => Promise.resolve(outbox.entries.map((entry) => {
        const state = outbox.drainState.get(entry);

        return {
          messageId: entry.messageId,
          attempts: state?.attempts ?? 0,
          availableAt: entry.availableAt,
          isClaimed: state?.claim !== undefined,
        };
      })),
    });
  });
});
