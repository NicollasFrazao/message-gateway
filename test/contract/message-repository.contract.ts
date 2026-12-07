import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { MessageRepository } from '../../src/application/ports.js';
import { ACCEPTED_AT, newMessage } from '../support/messages.js';
import type { ContractCase } from './contract-case.js';

/** What the contract needs from each adapter's test file. */
export interface MessageRepositoryFixture {
  messages: MessageRepository;
  /** Makes an account the messages can belong to, and gives its id. */
  existingAccount: () => Promise<string>;
}

/** The behaviour every {@link MessageRepository} shares; each adapter's test file runs every case. */
export const messageRepositoryContract: readonly ContractCase<MessageRepositoryFixture>[] = [
  {
    name: 'stores a queued message with its events and finds it with every field',
    check: async ({
      messages,
      existingAccount,
    }) => {
      const message = newMessage(await existingAccount());

      await messages.insert(message);

      expect(await messages.findById(
        message.accountId,
        message.id,
      )).toEqual({
        id: message.id,
        accountId: message.accountId,
        channel: 'sms',
        recipient: '+5511987654321',
        content: {
          text: 'Your code is 1234',
          encoding: 'gsm7',
          segments: 1,
        },
        metadata: { orderId: 'A-1' },
        status: 'queued',
        attempts: 0,
        scheduledAt: null,
        createdAt: ACCEPTED_AT,
        events: [
          {
            type: 'accepted',
            at: ACCEPTED_AT,
            attempt: null,
            provider: null,
            reason: null,
          },
          {
            type: 'queued',
            at: ACCEPTED_AT,
            attempt: null,
            provider: null,
            reason: null,
          },
        ],
      });
    },
  },
  {
    name: 'keeps the content of each channel, the schedule and the rejection reason',
    check: async ({
      messages,
      existingAccount,
    }) => {
      const accountId = await existingAccount();
      const scheduledAt = new Date('2026-12-08T09:30:00.000Z');

      const email = newMessage(
        accountId,
        {
          draft: {
            channel: 'email',
            recipient: 'Jane@Example.COM',
            content: {
              subject: 'Hello',
              text: 'Hi Jane',
            },
            scheduledAt,
          },
        },
      );

      const push = newMessage(
        accountId,
        {
          status: 'rejected',
          draft: {
            channel: 'push',
            recipient: 'd'.repeat(64),
            content: {
              title: 'Hi',
              body: 'There',
              data: {
                deepLink: 'app://orders/1',
                'Some-Key': 'v',
              },
            },
            metadata: {},
          },
        },
      );

      await messages.insert(email);
      await messages.insert(push);

      expect(await messages.findById(
        accountId,
        email.id,
      )).toMatchObject({
        recipient: 'Jane@example.com',
        content: {
          subject: 'Hello',
          text: 'Hi Jane',
          html: null,
        },
        scheduledAt,
      });

      const stored = await messages.findById(
        accountId,
        push.id,
      );

      expect(stored).toMatchObject({
        status: 'rejected',
        content: {
          title: 'Hi',
          body: 'There',
          data: {
            deepLink: 'app://orders/1',
            'Some-Key': 'v',
          },
        },
        metadata: {},
      });

      expect(stored?.events.at(-1)).toMatchObject({
        type: 'rejected',
        reason: 'opted_out',
      });
    },
  },
  {
    name: 'finds nothing for an unknown id or another account’s id',
    check: async ({
      messages,
      existingAccount,
    }) => {
      const message = newMessage(await existingAccount());

      await messages.insert(message);

      expect(await messages.findById(
        message.accountId,
        `msg-${randomUUID()}`,
      )).toBeNull();

      expect(await messages.findById(
        await existingAccount(),
        message.id,
      )).toBeNull();
    },
  },
  {
    name: 'refuses a second message with the same id and creation time',
    check: async ({
      messages,
      existingAccount,
    }) => {
      const message = newMessage(await existingAccount());

      await messages.insert(message);

      await expect(messages.insert(newMessage(
        message.accountId,
        { id: message.id },
      ))).rejects.toThrow();
    },
  },
];
