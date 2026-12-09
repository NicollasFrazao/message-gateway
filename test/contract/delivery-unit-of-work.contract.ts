import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { DeliveryUnitOfWork, MessageKey } from '../../src/application/ports.js';
import type { Message, MessageEvent } from '../../src/domain/message.js';
import { newMessage } from '../support/messages.js';
import type { ContractCase } from './contract-case.js';

/** What the contract needs from each adapter's test file. */
export interface DeliveryUnitOfWorkFixture {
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
];
