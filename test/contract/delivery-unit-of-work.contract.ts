import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { DeliveryUnitOfWork, MessageKey } from '../../src/application/ports.js';
import type { Message, MessageEvent } from '../../src/domain/message.js';
import { newMessage } from '../support/messages.js';
import type { ContractCase } from './contract-case.js';
import {
  checkCommittedDeliveries,
  checkLiveOf,
  deliveriesTo,
  storeWebhook,
  type WebhookScopeFixture,
  writeInOneStatement,
} from './webhook-scope.js';

/** What the contract needs from each adapter's test file. */
export interface DeliveryUnitOfWorkFixture extends WebhookScopeFixture {
  unitOfWork: DeliveryUnitOfWork;
  /** The account every message of the case belongs to, stored already. */
  accountId: string;
  /** Stores a new message with its events, outside any run. */
  add: (message: Message) => Promise<void>;
  /** The stored events of the message, oldest first. */
  events: (key: MessageKey) => Promise<MessageEvent[]>;
}

/** The key of `message`. */
function keyOf(message: Message): MessageKey {
  return {
    messageId: message.id,
    messageCreatedAt: message.acceptedAt,
  };
}

const LATER = new Date('2026-12-07T10:00:05.000Z');
const LATEST = new Date('2026-12-07T10:00:06.000Z');

/** Stores a new message of the fixture's account and moves it to `sent` through `provider`, under `providerMessageId`. */
async function storeSent(
  fixture: DeliveryUnitOfWorkFixture,
  provider: string,
  providerMessageId: string,
  acceptedAt?: Date,
): Promise<Message> {
  const message = newMessage(
    fixture.accountId,
    acceptedAt === undefined ? {} : { acceptedAt },
  );

  await fixture.add(message);

  await fixture.unitOfWork.run(async (scope) => {
    const loaded = await scope.load(keyOf(message));

    if (loaded !== null) {
      loaded.startAttempt(
        LATER,
        provider,
      );

      loaded.markSent(
        LATEST,
        providerMessageId,
      );

      await scope.save(loaded);
    }
  });

  return message;
}

/** The behaviour every {@link DeliveryUnitOfWork} shares; each adapter's test file runs every case. */
export const deliveryUnitOfWorkContract: readonly ContractCase<DeliveryUnitOfWorkFixture>[] = [
  {
    name: 'loads nothing for an unknown message',
    check: async ({ unitOfWork }) => {
      expect(await unitOfWork.run(async (scope) => scope.load({
        messageId: 'msg-unknown',
        messageCreatedAt: LATER,
      }))).toBeNull();
    },
  },
  {
    name: 'loads a stored message with its parts, status, attempts and last provider, no provider message id, and no events',
    check: async ({
      unitOfWork,
      accountId,
      add,
    }) => {
      const message = newMessage(
        accountId,
        { draft: { scheduledAt: LATEST } },
      );

      message.startAttempt(
        LATER,
        'sms_primary',
      );

      await add(message);

      const loaded = await unitOfWork.run(async (scope) => scope.load(keyOf(message)));

      expect(loaded).toMatchObject({
        id: message.id,
        accountId,
        channel: 'sms',
        recipient: message.recipient,
        content: message.content,
        metadata: message.metadata,
        scheduledAt: LATEST,
        acceptedAt: message.acceptedAt,
        status: 'sending',
        attempts: 1,
        lastProvider: 'sms_primary',
        providerMessageId: null,
        events: [],
      });
    },
  },
  {
    name: 'saves the status, attempts and provider, and appends only the events not saved yet',
    check: async ({
      unitOfWork,
      accountId,
      add,
      events,
    }) => {
      const message = newMessage(accountId);

      await add(message);

      await unitOfWork.run(async (scope) => {
        const loaded = await scope.load(keyOf(message));

        loaded?.startAttempt(
          LATER,
          'sms_backup',
        );

        if (loaded !== null) {
          await scope.save(loaded);

          loaded.enqueue(
            LATEST,
            'timeout',
          );

          await scope.save(loaded);
        }
      });

      const reloaded = await unitOfWork.run(async (scope) => scope.load(keyOf(message)));

      expect(reloaded).toMatchObject({
        status: 'queued',
        attempts: 1,
        lastProvider: 'sms_backup',
      });

      expect(await events(keyOf(message))).toEqual([
        ...message.events,
        {
          type: 'sending',
          at: LATER,
          attempt: 1,
          provider: 'sms_backup',
          reason: null,
        },
        {
          type: 'queued',
          at: LATEST,
          attempt: 1,
          provider: 'sms_backup',
          reason: 'timeout',
        },
      ]);
    },
  },
  {
    name: 'saves the provider message id of a sent message, and loads it back',
    check: async ({
      unitOfWork,
      accountId,
      add,
    }) => {
      const message = newMessage(accountId);

      await add(message);

      await unitOfWork.run(async (scope) => {
        const loaded = await scope.load(keyOf(message));

        if (loaded !== null) {
          loaded.startAttempt(
            LATER,
            'sms_primary',
          );

          loaded.markSent(
            LATEST,
            'sms_primary_1',
          );

          await scope.save(loaded);
        }
      });

      const reloaded = await unitOfWork.run(async (scope) => scope.load(keyOf(message)));

      expect(reloaded).toMatchObject({
        status: 'sent',
        providerMessageId: 'sms_primary_1',
      });
    },
  },
  {
    name: 'loads a sent message by its provider and provider message id',
    check: async (fixture) => {
      const providerMessageId = `pm-${randomUUID()}`;

      const message = await storeSent(
        fixture,
        'sms_primary',
        providerMessageId,
      );

      const loaded = await fixture.unitOfWork.run(async (scope) => scope.loadByProviderMessage({
        provider: 'sms_primary',
        providerMessageId,
      }));

      expect(loaded).toMatchObject({
        id: message.id,
        acceptedAt: message.acceptedAt,
        status: 'sent',
        lastProvider: 'sms_primary',
        providerMessageId,
        events: [],
      });
    },
  },
  {
    name: 'loads nothing by an unknown provider message id, nor by a known one under another provider',
    check: async (fixture) => {
      const providerMessageId = `pm-${randomUUID()}`;

      await storeSent(
        fixture,
        'sms_primary',
        providerMessageId,
      );

      const [
        unknownId,
        otherProvider,
      ] = await fixture.unitOfWork.run(async (scope) => Promise.all([
        scope.loadByProviderMessage({
          provider: 'sms_primary',
          providerMessageId: `pm-${randomUUID()}`,
        }),
        scope.loadByProviderMessage({
          provider: 'sms_backup',
          providerMessageId,
        }),
      ]));

      expect(unknownId).toBeNull();
      expect(otherProvider).toBeNull();
    },
  },
  {
    name: 'loads the newest message when two share a provider message id',
    check: async (fixture) => {
      const providerMessageId = `pm-${randomUUID()}`;

      await storeSent(
        fixture,
        'sms_primary',
        providerMessageId,
        new Date('2026-12-06T10:00:00.000Z'),
      );

      const newest = await storeSent(
        fixture,
        'sms_primary',
        providerMessageId,
      );

      const loaded = await fixture.unitOfWork.run(async (scope) => scope.loadByProviderMessage({
        provider: 'sms_primary',
        providerMessageId,
      }));

      expect(loaded?.id).toBe(newest.id);
    },
  },
  {
    name: 'saves a message loaded by its provider message id',
    check: async (fixture) => {
      const providerMessageId = `pm-${randomUUID()}`;

      const message = await storeSent(
        fixture,
        'sms_primary',
        providerMessageId,
      );

      await fixture.unitOfWork.run(async (scope) => {
        const loaded = await scope.loadByProviderMessage({
          provider: 'sms_primary',
          providerMessageId,
        });

        loaded?.markDelivered(LATEST);

        if (loaded !== null) {
          await scope.save(loaded);
        }
      });

      expect(await fixture.unitOfWork.run(async (scope) => scope.load(keyOf(message)))).toMatchObject({ status: 'delivered' });

      expect((await fixture.events(keyOf(message))).at(-1)).toEqual({
        type: 'delivered',
        at: LATEST,
        attempt: 1,
        provider: 'sms_primary',
        reason: null,
      });
    },
  },
  {
    name: 'loads many messages at once, one result per key in the order given, null for an unknown key',
    check: async ({
      unitOfWork,
      accountId,
      add,
    }) => {
      const first = newMessage(accountId);
      const second = newMessage(accountId);

      second.startAttempt(
        LATER,
        'sms_primary',
      );

      await add(first);
      await add(second);

      const loaded = await unitOfWork.run(async (scope) => scope.loadMany([
        keyOf(second),
        {
          messageId: 'msg-unknown',
          messageCreatedAt: LATER,
        },
        keyOf(first),
      ]));

      expect(loaded.map((message) => message?.id ?? null)).toEqual([
        second.id,
        null,
        first.id,
      ]);

      expect(loaded[0]).toMatchObject({
        status: 'sending',
        attempts: 1,
        lastProvider: 'sms_primary',
        events: [],
      });

      expect(await unitOfWork.run(async (scope) => scope.loadMany([]))).toEqual([]);
    },
  },
  {
    name: 'saves many messages at once, numbering each one\'s new events after its own last stored one',
    check: async ({
      unitOfWork,
      accountId,
      add,
      events,
    }) => {
      const first = newMessage(accountId);
      const second = newMessage(accountId);

      await add(first);
      await add(second);

      // The first message has one more event stored than the second before the batch.
      await unitOfWork.run(async (scope) => {
        const loaded = await scope.load(keyOf(first));

        loaded?.startAttempt(
          LATER,
          'sms_primary',
        );

        if (loaded !== null) {
          await scope.save(loaded);
        }
      });

      await unitOfWork.run(async (scope) => {
        const [
          loadedFirst,
          loadedSecond,
        ] = await scope.loadMany([
          keyOf(first),
          keyOf(second),
        ]);

        if (
          loadedFirst === null
          || loadedFirst === undefined
          || loadedSecond === null
          || loadedSecond === undefined
        ) {
          throw new Error('the messages were not loaded');
        }

        loadedFirst.markSent(
          LATEST,
          'sms_primary_1',
        );

        loadedSecond.startAttempt(
          LATER,
          'sms_backup',
        );

        await scope.saveMany([
          loadedFirst,
          loadedSecond,
        ]);

        // A second save in the same run appends only what is new since the first.
        loadedSecond.enqueue(
          LATEST,
          'timeout',
        );

        await scope.saveMany([loadedSecond]);
        await scope.saveMany([]);
      });

      const reloaded = await unitOfWork.run(async (scope) => scope.loadMany([
        keyOf(first),
        keyOf(second),
      ]));

      expect(reloaded[0]).toMatchObject({
        status: 'sent',
        attempts: 1,
        lastProvider: 'sms_primary',
        providerMessageId: 'sms_primary_1',
      });

      expect(reloaded[1]).toMatchObject({
        status: 'queued',
        attempts: 1,
        lastProvider: 'sms_backup',
        providerMessageId: null,
      });

      expect(await events(keyOf(first))).toEqual([
        ...first.events,
        {
          type: 'sending',
          at: LATER,
          attempt: 1,
          provider: 'sms_primary',
          reason: null,
        },
        {
          type: 'sent',
          at: LATEST,
          attempt: 1,
          provider: 'sms_primary',
          reason: null,
        },
      ]);

      expect(await events(keyOf(second))).toEqual([
        ...second.events,
        {
          type: 'sending',
          at: LATER,
          attempt: 1,
          provider: 'sms_backup',
          reason: null,
        },
        {
          type: 'queued',
          at: LATEST,
          attempt: 1,
          provider: 'sms_backup',
          reason: 'timeout',
        },
      ]);
    },
  },
  {
    name: 'commits nothing of a run that throws',
    check: async ({
      unitOfWork,
      accountId,
      add,
      events,
    }) => {
      const message = newMessage(accountId);

      await add(message);

      await expect(unitOfWork.run(async (scope) => {
        const loaded = await scope.load(keyOf(message));

        loaded?.startAttempt(
          LATER,
          'sms_primary',
        );

        if (loaded !== null) {
          await scope.save(loaded);
        }

        throw new Error('crash before the commit');
      })).rejects.toThrow('crash before the commit');

      expect(await unitOfWork.run(async (scope) => scope.load(keyOf(message)))).toMatchObject({
        status: 'queued',
        attempts: 0,
        lastProvider: null,
      });

      expect(await events(keyOf(message))).toEqual(message.events);
    },
  },
  {
    name: 'restores the expiry of a message, or null, through every load',
    check: async ({
      unitOfWork,
      accountId,
      add,
    }) => {
      const expiresAt = new Date(LATEST.getTime() + 60_000);
      const providerMessageId = `pm-${randomUUID()}`;

      const named = newMessage(
        accountId,
        { draft: { expiresAt } },
      );

      const unnamed = newMessage(accountId);

      await add(named);
      await add(unnamed);

      await unitOfWork.run(async (scope) => {
        const stored = await scope.load(keyOf(named));

        stored?.startAttempt(
          LATER,
          'sms_primary',
        );

        stored?.markSent(
          LATEST,
          providerMessageId,
        );

        if (stored !== null) {
          await scope.save(stored);
        }
      });

      const loaded = await unitOfWork.run(async (scope) => scope.load(keyOf(named)));

      const loadedMany = await unitOfWork.run(async (scope) => scope.loadMany([
        keyOf(named),
        keyOf(unnamed),
      ]));

      const byProvider = await unitOfWork.run(async (scope) => scope.loadByProviderMessage({
        provider: 'sms_primary',
        providerMessageId,
      }));

      expect(loaded?.expiresAt).toEqual(expiresAt);

      expect(loadedMany.map((message) => message?.expiresAt)).toEqual([
        expiresAt,
        null,
      ]);

      expect(byProvider?.expiresAt).toEqual(expiresAt);
    },
  },
  {
    name: 'restores the webhook ids of a message, or null, through every load',
    check: async ({
      unitOfWork,
      accountId,
      add,
    }) => {
      const webhookIds = [
        'wh_b',
        'wh_a',
      ];

      const providerMessageId = `pm-${randomUUID()}`;

      const named = newMessage(
        accountId,
        { draft: { webhookIds } },
      );

      const unnamed = newMessage(accountId);

      await add(named);
      await add(unnamed);

      await unitOfWork.run(async (scope) => {
        const stored = await scope.load(keyOf(named));

        stored?.startAttempt(
          LATER,
          'sms_primary',
        );

        stored?.markSent(
          LATEST,
          providerMessageId,
        );

        if (stored !== null) {
          await scope.save(stored);
        }
      });

      const loaded = await unitOfWork.run(async (scope) => scope.load(keyOf(named)));

      const loadedMany = await unitOfWork.run(async (scope) => scope.loadMany([
        keyOf(named),
        keyOf(unnamed),
      ]));

      const byProvider = await unitOfWork.run(async (scope) => scope.loadByProviderMessage({
        provider: 'sms_primary',
        providerMessageId,
      }));

      expect(loaded?.webhookIds).toEqual(webhookIds);

      expect(loadedMany.map((message) => message?.webhookIds)).toEqual([
        webhookIds,
        null,
      ]);

      expect(byProvider?.webhookIds).toEqual(webhookIds);
    },
  },
  {
    name: 'reads the live webhooks of the accounts, disabled ones included, deleted ones and other accounts left out',
    check: async (fixture) => {
      await checkLiveOf(
        fixture,
        async (work) => fixture.unitOfWork.run(work),
      );
    },
  },
  {
    name: 'writes many webhook deliveries with one statement, committed with the event',
    check: async (fixture) => {
      const message = newMessage(fixture.accountId);

      await fixture.add(message);

      const webhooks = [
        await storeWebhook(
          fixture.webhooks,
          fixture.accountId,
        ),
        await storeWebhook(
          fixture.webhooks,
          fixture.accountId,
        ),
      ];

      const deliveries = deliveriesTo(
        message,
        webhooks,
      );

      await fixture.unitOfWork.run(async (scope) => {
        const loaded = await scope.load(keyOf(message));

        if (loaded !== null) {
          loaded.startAttempt(
            LATER,
            'sms_primary',
          );

          await scope.save(loaded);
        }

        await writeInOneStatement(
          fixture,
          scope,
          deliveries,
        );
      });

      await checkCommittedDeliveries(
        fixture,
        message,
        deliveries,
      );
    },
  },
  {
    name: 'leaves neither the event nor its webhook deliveries when the work throws',
    check: async (fixture) => {
      const message = newMessage(fixture.accountId);
      const failure = new Error('the event could not be recorded');

      await fixture.add(message);

      const webhook = await storeWebhook(
        fixture.webhooks,
        fixture.accountId,
      );

      const eventsBefore = await fixture.events(keyOf(message));

      await expect(fixture.unitOfWork.run(async (scope) => {
        const loaded = await scope.load(keyOf(message));

        if (loaded !== null) {
          loaded.startAttempt(
            LATER,
            'sms_primary',
          );

          await scope.save(loaded);
        }

        await scope.webhookDeliveries.addMany(deliveriesTo(
          message,
          [webhook],
        ));

        throw failure;
      })).rejects.toBe(failure);

      expect(await fixture.events(keyOf(message))).toEqual(eventsBefore);
      expect(await fixture.deliveries(message.id)).toEqual([]);
    },
  },
];
