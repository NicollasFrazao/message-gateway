import { describe, expect, it } from 'vitest';
import { ApplicationError, IdempotencyKeyInFlightError, IdempotencyKeyReusedError } from '../../../src/application/errors.js';
import { getBatch, messageBatchUseCases, type BatchItem, type SubmitBatchInput } from '../../../src/application/message-batches.js';
import { submitMessage, type MessageSubmission } from '../../../src/application/messages.js';
import type { PreparedResponse, StoredMessage, StoredMessageBatch } from '../../../src/application/ports.js';
import { InvalidIdempotencyKeyError, InvalidMessageBatchError } from '../../../src/domain/errors.js';
import { OptOut } from '../../../src/domain/opt-out.js';
import { FakeClock, sequentialIds, testWebhookFanOut } from '../../support/fakes.js';
import { InMemorySubmissionUnitOfWork } from '../../support/in-memory-submission.js';
import { watchedWebhooks } from '../../support/submission-webhooks.js';

const NOW = new Date('2026-12-08T10:00:00.000Z');

const ACCOUNT_ID = 'acct_1';

/** An SMS to `recipient`. */
function sms(recipient = '+5511987654321'): MessageSubmission {
  return {
    channel: 'sms',
    recipient,
    content: { text: 'Your code is 1234' },
  };
}

/** A response that names the message, as the HTTP layer would serialize it. */
function respondMessage(message: StoredMessage): PreparedResponse {
  return {
    status: 201,
    headers: { location: `/v1/messages/${message.id}` },
    body: JSON.stringify({
      id: message.id,
      batchId: message.batchId,
    }),
  };
}

/** A response that names the batch and its counts. */
function respondBatch(batch: StoredMessageBatch): PreparedResponse {
  return {
    status: 201,
    headers: { location: `/v1/message-batches/${batch.id}` },
    body: JSON.stringify({
      id: batch.id,
      counts: batch.counts,
    }),
  };
}

function setup() {
  const unitOfWork = new InMemorySubmissionUnitOfWork();
  const webhooks = watchedWebhooks(unitOfWork);

  const fanOut = testWebhookFanOut();

  const dependencies = {
    ...fanOut,
    unitOfWork,
    clock: new FakeClock(NOW),
    ids: sequentialIds('id'),
    batches: unitOfWork.stores.batches,
    webhooks: webhooks.repository,
  };

  const useCases = messageBatchUseCases(dependencies);

  return {
    unitOfWork,
    webhooks,
    stores: unitOfWork.stores,
    useCases,
    submit: (
      items: readonly BatchItem[],
      input: Partial<SubmitBatchInput> = {},
    ) => useCases.submit({
      accountId: ACCOUNT_ID,
      idempotencyKey: 'batch-key',
      items,
      respondMessage,
      respondBatch,
      ...input,
    }),
    submitSingle: (
      key: string,
      submission: MessageSubmission,
    ) => submitMessage(
      dependencies,
      {
        accountId: ACCOUNT_ID,
        idempotencyKey: key,
        submission,
        respond: respondMessage,
      },
    ),
  };
}

/** The batch the response names, read back from the store. */
async function storedBatch(
  stores: ReturnType<typeof setup>['stores'],
  response: PreparedResponse,
): Promise<StoredMessageBatch | null> {
  return stores.batches.findById(
    ACCOUNT_ID,
    (JSON.parse(response.body) as { id: string }).id,
  );
}

describe('submitBatch', () => {
  it('gives each item its outcome: accepted, rejected, replayed or invalid', async () => {
    const {
      submit,
      submitSingle,
      stores,
    } = setup();

    await stores.optOuts.insertOrGet(OptOut.create({
      id: 'opt-1',
      accountId: ACCOUNT_ID,
      channel: 'sms',
      recipient: '+5511900000003',
      createdAt: NOW,
    }));

    const single = await submitSingle(
      'earlier',
      sms('+5511900000002'),
    );

    const { response } = await submit([
      { submission: sms('+5511900000000') },
      { submission: sms('not a phone') },
      {
        submission: sms('+5511900000002'),
        idempotencyKey: 'earlier',
      },
      { submission: sms('+5511900000003') },
      {
        submission: {
          channel: 'email',
          recipient: 'ana@example.com',
          content: {
            subject: '',
            text: 'Hello',
          },
        },
      },
      {
        submission: sms('+5511900000005'),
        idempotencyKey: '',
      },
    ]);

    const batch = await storedBatch(
      stores,
      response,
    );

    expect(batch?.counts).toEqual({
      accepted: 1,
      replayed: 1,
      rejected: 1,
      invalid: 3,
    });

    expect(batch?.results.map((result) => (result.outcome === 'invalid'
      ? `${result.code} at ${String(result.field)}`
      : result.outcome))).toEqual([
      'accepted',
      'invalid_recipient at recipient',
      'replayed',
      'rejected',
      'invalid_content at content',
      'invalid_idempotency_key at idempotencyKey',
    ]);

    expect(batch?.results[2]).toEqual({
      outcome: 'replayed',
      messageId: (JSON.parse(single.response.body) as { id: string }).id,
    });

    expect(stores.outbox.entries).toHaveLength(2);

    const created = await stores.messages.list({
      accountId: ACCOUNT_ID,
      batchId: batch?.id ?? '',
      limit: 10,
    });

    expect(created.map((message) => message.status).toSorted((
      left,
      right,
    ) => left.localeCompare(right))).toEqual([
      'queued',
      'rejected',
    ]);
  });

  it('treats a key repeated in the batch as a single submission would: a replay, or invalid for another message', async () => {
    const {
      submit,
      stores,
    } = setup();

    const { response } = await submit([
      {
        submission: sms('+5511900000001'),
        idempotencyKey: 'twice',
      },
      {
        submission: sms('+5511900000001'),
        idempotencyKey: 'twice',
      },
      {
        submission: sms('+5511900000009'),
        idempotencyKey: 'twice',
      },
    ]);

    const batch = await storedBatch(
      stores,
      response,
    );

    const first = batch?.results[0];

    expect(batch?.results).toEqual([
      first,
      {
        outcome: 'replayed',
        messageId: first?.outcome === 'accepted' ? first.messageId : 'not accepted',
      },
      {
        outcome: 'invalid',
        code: 'idempotency_key_reused',
        detail: 'this idempotency key was used for a different request',
        field: 'idempotencyKey',
      },
    ]);
  });

  it('stores the key of each new item with the response a single submission would get', async () => {
    const {
      submit,
      submitSingle,
    } = setup();

    const { response } = await submit([
      {
        submission: sms(),
        idempotencyKey: 'item-key',
      },
    ]);

    const alone = await submitSingle(
      'item-key',
      sms(),
    );

    expect(alone.replayed).toBe(true);

    expect(JSON.parse(alone.response.body)).toEqual({
      id: 'id-2',
      batchId: (JSON.parse(response.body) as { id: string }).id,
    });
  });

  it('replays the batch for the same key and items, and refuses other items under it', async () => {
    const {
      submit,
      unitOfWork,
    } = setup();

    const items = [{ submission: sms() }];
    const first = await submit(items);
    const second = await submit(items);

    expect(second).toEqual({
      replayed: true,
      response: first.response,
    });

    expect(unitOfWork.commits).toBe(2);
    await expect(submit([{ submission: sms('+5511900000001') }])).rejects.toThrow(IdempotencyKeyReusedError);
  });

  it('keeps the batch key apart from a message key that reads the same', async () => {
    const {
      submit,
      submitSingle,
    } = setup();

    await submitSingle(
      'batch-key',
      sms(),
    );

    await expect(submit([{ submission: sms() }])).resolves.toMatchObject({ replayed: false });
  });

  it('refuses the batch while another transaction holds its key or the key of an item', async () => {
    const {
      submit,
      unitOfWork,
    } = setup();

    await unitOfWork.run(async (scope) => {
      await scope.idempotency.tryLock(
        ACCOUNT_ID,
        'held',
      );

      await expect(submit([
        {
          submission: sms(),
          idempotencyKey: 'held',
        },
      ])).rejects.toThrow(IdempotencyKeyInFlightError);
    });

    expect(unitOfWork.stores.batches.batches.size).toBe(0);
  });

  it('refuses a bad batch key, no item and 1001 items before any transaction', async () => {
    const {
      submit,
      unitOfWork,
    } = setup();

    await expect(submit(
      [{ submission: sms() }],
      { idempotencyKey: '' },
    )).rejects.toThrow(InvalidIdempotencyKeyError);

    await expect(submit([])).rejects.toThrow(InvalidMessageBatchError);

    await expect(submit(Array.from(
      { length: 1001 },
      () => ({ submission: sms() }),
    ))).rejects.toThrow(InvalidMessageBatchError);

    expect(unitOfWork.commits).toBe(0);
  });

  it('lets an error that is not a broken rule through', async () => {
    const { submit } = setup();

    const broken = {
      get submission(): MessageSubmission {
        throw new TypeError('not a submission');
      },
    };

    await expect(submit([broken])).rejects.toThrow(TypeError);
  });
});

describe('getBatch', () => {
  it('gives the account its batch and 404s another account', async () => {
    const {
      submit,
      stores,
      useCases,
    } = setup();

    const { response } = await submit([{ submission: sms() }]);
    const { id } = JSON.parse(response.body) as { id: string };

    await expect(useCases.get(
      ACCOUNT_ID,
      id,
    )).resolves.toMatchObject({
      id,
      itemCount: 1,
    });

    await expect(getBatch(
      stores.batches,
      'acct_2',
      id,
    )).rejects.toThrow(ApplicationError);
  });
});

describe('submitBatch with webhook ids', () => {
  it('reads no webhook when no item names one', async () => {
    const {
      submit,
      webhooks,
    } = setup();

    await submit([
      { submission: sms() },
      {
        submission: {
          ...sms(),
          webhookIds: [],
        },
      },
    ]);

    expect(webhooks.reads).toEqual([]);
  });

  it('makes an item that names an unusable webhook invalid at that id, and accepts the others', async () => {
    const {
      submit,
      webhooks,
      stores,
    } = setup();

    await webhooks.add(
      'wh-1',
      ACCOUNT_ID,
    );

    await webhooks.add(
      'wh-off',
      ACCOUNT_ID,
      'disabled',
    );

    const result = await submit([
      {
        submission: {
          ...sms(),
          webhookIds: ['wh-1'],
        },
      },
      {
        submission: {
          ...sms(),
          webhookIds: [
            'wh-1',
            'wh-off',
          ],
        },
        idempotencyKey: 'item-key',
      },
      {
        submission: {
          ...sms(),
          webhookIds: ['wh-9'],
        },
      },
      { submission: sms() },
    ]);

    expect(webhooks.reads).toEqual([false]);

    const batch = await storedBatch(
      stores,
      result.response,
    );

    expect(batch?.results).toEqual([
      {
        outcome: 'accepted',
        messageId: 'id-2',
      },
      {
        outcome: 'invalid',
        code: 'unknown_webhook',
        detail: 'webhook wh-off is not an enabled webhook of the account',
        field: 'webhookIds/1',
      },
      {
        outcome: 'invalid',
        code: 'unknown_webhook',
        detail: 'webhook wh-9 is not an enabled webhook of the account',
        field: 'webhookIds/0',
      },
      {
        outcome: 'accepted',
        messageId: 'id-5',
      },
    ]);

    expect((await stores.messages.findById(
      ACCOUNT_ID,
      'id-2',
    ))?.webhookIds).toEqual(['wh-1']);

    expect(await stores.idempotency.find(
      ACCOUNT_ID,
      'item-key',
    )).toBeNull();
  });
});
