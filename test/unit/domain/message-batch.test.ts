import { describe, expect, it } from 'vitest';
import { InvalidMessageBatchError } from '../../../src/domain/errors.js';
import { BATCH_MAX_ITEMS, MessageBatch, requireBatchSize, type BatchItemResult } from '../../../src/domain/message-batch.js';

const CREATED_AT = new Date('2026-12-08T10:00:00.000Z');

const ACCEPTED: BatchItemResult = {
  outcome: 'accepted',
  messageId: 'msg-1',
};

/** A batch of `results`, with valid ids unless the test gives others. */
function batchOf(
  results: readonly BatchItemResult[],
  ids: Partial<{
    id: string;
    accountId: string;
  }> = {},
): MessageBatch {
  return MessageBatch.create({
    id: ids.id ?? 'batch-1',
    accountId: ids.accountId ?? 'acct_1',
    createdAt: CREATED_AT,
    results,
  });
}

describe('MessageBatch', () => {
  it('counts each outcome, and the counts add up to the item count', () => {
    const batch = batchOf([
      ACCEPTED,
      ACCEPTED,
      {
        outcome: 'rejected',
        messageId: 'msg-3',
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
    ]);

    expect(batch.itemCount).toBe(5);

    expect(batch.counts).toEqual({
      accepted: 2,
      replayed: 1,
      rejected: 1,
      invalid: 1,
    });

    expect(Object.isFrozen(batch.results)).toBe(true);
  });

  it(`accepts ${BATCH_MAX_ITEMS} items and refuses none or one more`, () => {
    expect(batchOf(Array.from(
      { length: BATCH_MAX_ITEMS },
      () => ACCEPTED,
    )).itemCount).toBe(1000);

    expect(() => batchOf([])).toThrow(InvalidMessageBatchError);

    expect(() => batchOf(Array.from(
      { length: BATCH_MAX_ITEMS + 1 },
      () => ACCEPTED,
    ))).toThrow(InvalidMessageBatchError);

    expect(() => {
      requireBatchSize(1001);
    }).toThrow('a batch holds 1 to 1000 messages');

    expect(() => {
      requireBatchSize(1);
    }).not.toThrow();
  });

  it.each([
    { id: '' },
    { accountId: 'a'.repeat(129) },
  ])('refuses ids out of bounds: %o', (ids) => {
    expect(() => batchOf(
      [ACCEPTED],
      ids,
    )).toThrow(InvalidMessageBatchError);
  });
});
