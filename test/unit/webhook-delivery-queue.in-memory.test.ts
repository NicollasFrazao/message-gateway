import { randomUUID } from 'node:crypto';
import { describe, it } from 'vitest';
import { QUEUE_TIMING } from '../contract/message-queue.contract.js';
import { deliveredPayload, webhookDeliveryQueueContract } from '../contract/webhook-delivery-queue.contract.js';
import { FakeClock, ManualTimer } from '../support/fakes.js';
import { InMemoryWebhookDeliveries } from '../support/in-memory-webhook-deliveries.js';
import { InMemoryWebhookDeliveryQueue } from '../support/in-memory-webhook-delivery-queue.js';

const WEBHOOK_ID = 'wh-queue';

describe('WebhookDeliveryQueue in memory', () => {
  it.each(webhookDeliveryQueueContract)('$name', async ({ check }) => {
    const deliveries = new InMemoryWebhookDeliveries();
    const clock = new FakeClock();
    const timer = new ManualTimer();

    await check({
      newQueue: () => new InMemoryWebhookDeliveryQueue(
        deliveries,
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

        const added = Array.from(
          { length: count },
          (
            _ignored,
            index,
          ) => {
            const eventId = `evt-${randomUUID()}`;
            const messageId = `msg-${randomUUID()}`;

            return {
              id: `whd-${randomUUID()}`,
              accountId: 'acct-queue',
              webhookId: WEBHOOK_ID,
              eventId,
              eventType: 'message.delivered' as const,
              messageId,
              messageCreatedAt: clock.now(),
              payload: deliveredPayload(
                eventId,
                messageId,
              ),
              availableAt: new Date(nowMs - (count - 1 - index)),
              createdAt: clock.now(),
            };
          },
        );

        await deliveries.addMany(added);

        return added.map((delivery) => delivery.id);
      },
      addRenewed: async ({
        attemptLimit,
        deadlineAt,
      }) => {
        const id = `whd-${randomUUID()}`;
        const eventId = `evt-${randomUUID()}`;
        const messageId = `msg-${randomUUID()}`;

        await deliveries.addMany([
          {
            id,
            accountId: 'acct-queue',
            webhookId: WEBHOOK_ID,
            eventId,
            eventType: 'message.delivered',
            messageId,
            messageCreatedAt: clock.now(),
            payload: deliveredPayload(
              eventId,
              messageId,
            ),
            availableAt: clock.now(),
            createdAt: clock.now(),
          },
        ]);

        const row = deliveries.rows.find((candidate) => candidate.id === id);

        if (row !== undefined) {
          row.attemptLimit = attemptLimit;
          row.deadlineAt = deadlineAt;
        }

        return id;
      },
      deleteWebhook: () => {
        deliveries.cancelPendingOf(WEBHOOK_ID);

        return Promise.resolve();
      },
      rows: () => Promise.resolve(deliveries.rows.map((row) => ({
        id: row.id,
        status: row.status,
        attempts: row.attempts,
        availableAt: row.availableAt,
        lastStatusCode: row.lastStatusCode,
        reason: row.reason,
        isClaimed: row.claim !== undefined,
      }))),
      attempts: () => Promise.resolve(deliveries.attempts.map((attempt) => ({ ...attempt }))),
    });
  });
});
