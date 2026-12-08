import { expect } from 'vitest';
import type { MessageRepository, Outbox, OutboxEntry } from '../../src/application/ports.js';
import { ACCEPTED_AT, newMessage } from '../support/messages.js';
import type { ContractCase } from './contract-case.js';

/** What the contract needs from each adapter's test file. */
export interface OutboxFixture {
  outbox: Outbox;
  /** Where the messages the entries belong to are stored first. */
  messages: MessageRepository;
  /** Makes an account the messages can belong to, and gives its id. */
  existingAccount: () => Promise<string>;
  /** The entries of a message, read past the port, which has no reader. */
  entriesOf: (messageId: string) => Promise<OutboxEntry[]>;
}

/** The entry of a new, stored message, available at `availableAt`. */
async function entryOfStoredMessage(
  fixture: OutboxFixture,
  availableAt: Date,
): Promise<OutboxEntry> {
  const message = newMessage(await fixture.existingAccount());

  await fixture.messages.insert(message);

  return {
    messageId: message.id,
    messageCreatedAt: message.acceptedAt,
    partitionKey: message.accountId,
    availableAt,
  };
}

/** The behaviour every {@link Outbox} shares; each adapter's test file runs every case. */
export const outboxContract: readonly ContractCase<OutboxFixture>[] = [
  {
    name: 'adds the delivery work of a message, due at its available time',
    check: async (fixture) => {
      const entry = await entryOfStoredMessage(
        fixture,
        new Date('2026-12-08T09:30:00.000Z'),
      );

      await fixture.outbox.add(entry);

      expect(await fixture.entriesOf(entry.messageId)).toEqual([entry]);
    },
  },
  {
    name: 'refuses a second entry for the same message',
    check: async (fixture) => {
      const entry = await entryOfStoredMessage(
        fixture,
        ACCEPTED_AT,
      );

      await fixture.outbox.add(entry);

      await expect(fixture.outbox.add(entry)).rejects.toThrow();

      expect(await fixture.entriesOf(entry.messageId)).toHaveLength(1);
    },
  },
  {
    name: 'adds the work of many messages in one call, and nothing for none',
    check: async (fixture) => {
      const entries = [
        await entryOfStoredMessage(
          fixture,
          ACCEPTED_AT,
        ),
        await entryOfStoredMessage(
          fixture,
          new Date('2026-12-08T09:30:00.000Z'),
        ),
      ];

      await fixture.outbox.addMany([]);
      await fixture.outbox.addMany(entries);

      for (const entry of entries) {
        expect(await fixture.entriesOf(entry.messageId)).toEqual([entry]);
      }
    },
  },
];
