import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { MessageBatchRepository } from '../../src/application/ports.js';
import { MessageBatch } from '../../src/domain/message-batch.js';
import { ACCEPTED_AT } from '../support/messages.js';
import type { ContractCase } from './contract-case.js';

/** What the contract needs from each adapter's test file. */
export interface MessageBatchRepositoryFixture {
  batches: MessageBatchRepository;
  /** Makes an account the batches can belong to, and gives its id. */
  existingAccount: () => Promise<string>;
}

/** A batch of `accountId` with a fresh id and one result of each outcome. */
function newBatch(
  accountId: string,
  id = `batch-${randomUUID()}`,
): MessageBatch {
  return MessageBatch.create({
    id,
    accountId,
    createdAt: ACCEPTED_AT,
    results: [
      {
        outcome: 'accepted',
        messageId: 'msg-1',
      },
      {
        outcome: 'rejected',
        messageId: 'msg-2',
      },
      {
        outcome: 'replayed',
        messageId: null,
      },
      {
        outcome: 'invalid',
        code: 'invalid_recipient',
        detail: 'not a phone number',
        field: 'recipient',
      },
    ],
  });
}

/** The behaviour every {@link MessageBatchRepository} shares; each adapter's test file runs every case. */
export const messageBatchRepositoryContract: readonly ContractCase<MessageBatchRepositoryFixture>[] = [
  {
    name: 'gives back a stored batch with its counts and results, to its account only',
    check: async ({
      batches,
      existingAccount,
    }) => {
      const batch = newBatch(await existingAccount());

      await batches.insert(batch);

      expect(await batches.findById(
        batch.accountId,
        batch.id,
      )).toEqual({
        id: batch.id,
        accountId: batch.accountId,
        createdAt: ACCEPTED_AT,
        itemCount: 4,
        counts: {
          accepted: 1,
          replayed: 1,
          rejected: 1,
          invalid: 1,
        },
        results: batch.results,
      });

      expect(await batches.findById(
        await existingAccount(),
        batch.id,
      )).toBeNull();
    },
  },
  {
    name: 'refuses a batch with the id and creation time of another',
    check: async ({
      batches,
      existingAccount,
    }) => {
      const batch = newBatch(await existingAccount());

      await batches.insert(batch);

      await expect(batches.insert(newBatch(
        batch.accountId,
        batch.id,
      ))).rejects.toThrow();
    },
  },
];
