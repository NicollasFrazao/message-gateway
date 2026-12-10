import { describe, expect, it } from 'vitest';
import { ApplicationError, IdempotencyKeyInFlightError, IdempotencyKeyReusedError, UnknownWebhookError } from '../../../src/application/errors.js';
import { findUnknownWebhook, getMessage, listMessageEvents, listMessages, messageUseCases, submitMessage, type MessageSubmission, type SubmitMessageInput } from '../../../src/application/messages.js';
import type { PreparedResponse, StoredMessage } from '../../../src/application/ports.js';
import { InvalidIdempotencyKeyError, InvalidRecipientError } from '../../../src/domain/errors.js';
import { OptOut } from '../../../src/domain/opt-out.js';
import { Webhook } from '../../../src/domain/webhook.js';
import { FakeClock, sequentialIds, testWebhookFanOut } from '../../support/fakes.js';
import { InMemorySubmissionUnitOfWork } from '../../support/in-memory-submission.js';
import { watchedWebhooks } from '../../support/submission-webhooks.js';

const NOW = new Date('2026-12-07T10:00:00.000Z');

const SMS: MessageSubmission = {
  channel: 'sms',
  recipient: '+55 11 98765-4321',
  content: { text: 'Your code is 1234' },
  metadata: { orderId: 'A-1' },
};

/** A response that names the message and its status, as the HTTP layer would serialize it. */
function respond(message: StoredMessage): PreparedResponse {
  return {
    status: 201,
    headers: { location: `/v1/messages/${message.id}` },
    body: JSON.stringify({
      id: message.id,
      status: message.status,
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
    ids: sequentialIds('msg'),
    webhooks: webhooks.repository,
  };

  return {
    unitOfWork,
    webhooks,
    stores: unitOfWork.stores,
    submit: (input: Partial<SubmitMessageInput> = {}) => submitMessage(
      dependencies,
      {
        accountId: 'acct_1',
        idempotencyKey: 'key-1',
        submission: SMS,
        respond,
        ...input,
      },
    ),
  };
}

describe('submitMessage', () => {
  it('queues the message, adds its outbox entry and keeps the response under the key', async () => {
    const {
      submit,
      stores,
    } = setup();

    const result = await submit();

    expect(result).toEqual({
      replayed: false,
      response: {
        status: 201,
        headers: { location: '/v1/messages/msg-1' },
        body: '{"id":"msg-1","status":"queued"}',
      },
    });

    expect(await stores.messages.findById(
      'acct_1',
      'msg-1',
    )).toMatchObject({
      status: 'queued',
      recipient: '+5511987654321',
      createdAt: NOW,
      events: [
        { type: 'accepted' },
        { type: 'queued' },
      ],
    });

    expect(stores.outbox.entries).toEqual([
      {
        messageId: 'msg-1',
        messageCreatedAt: NOW,
        partitionKey: 'acct_1',
        availableAt: NOW,
      },
    ]);

    const record = await stores.idempotency.find(
      'acct_1',
      'key-1',
    );

    expect(record).toMatchObject({
      response: result.response,
      createdAt: NOW,
    });

    expect(record?.fingerprint).toMatch(/^[0-9a-f]{32}$/u);
  });

  it('makes a scheduled message due at its schedule', async () => {
    const {
      submit,
      stores,
    } = setup();

    const scheduledAt = new Date('2026-12-08T09:30:00.000Z');

    await submit({
      submission: {
        ...SMS,
        scheduledAt,
      },
    });

    expect(stores.outbox.entries[0]?.availableAt).toEqual(scheduledAt);
  });

  it('replays the stored response for the same key and the same request, writing nothing more', async () => {
    const {
      submit,
      stores,
    } = setup();

    const first = await submit();

    const again = await submit({
      submission: {
        ...SMS,
        recipient: '+5511987654321',
      },
    });

    expect(again).toEqual({
      replayed: true,
      response: first.response,
    });

    expect(stores.messages.messages.size).toBe(1);
    expect(stores.outbox.entries).toHaveLength(1);
  });

  it('refuses the same key for another request', async () => {
    const {
      submit,
      stores,
    } = setup();

    await submit();

    await expect(submit({
      submission: {
        ...SMS,
        content: { text: 'Another text' },
      },
    })).rejects.toThrow(IdempotencyKeyReusedError);

    expect(stores.messages.messages.size).toBe(1);
  });

  it('keeps keys apart per account', async () => {
    const { submit } = setup();

    await submit();

    const otherAccount = await submit({ accountId: 'acct_2' });

    expect(otherAccount.replayed).toBe(false);
  });

  it('refuses a key another transaction holds, writing nothing', async () => {
    const {
      submit,
      unitOfWork,
      stores,
    } = setup();

    let inFlight: Promise<unknown> = Promise.resolve();

    await unitOfWork.run(async (scope) => {
      await scope.idempotency.tryLock(
        'acct_1',
        'key-1',
      );

      inFlight = submit();

      await inFlight.catch(() => undefined);
    });

    await expect(inFlight).rejects.toThrow(IdempotencyKeyInFlightError);
    await expect(inFlight).rejects.toMatchObject({ code: 'idempotency_key_in_flight' });
    expect(stores.messages.messages.size).toBe(0);
  });

  it('rejects a message to an opted-out recipient, with no outbox entry', async () => {
    const {
      submit,
      stores,
    } = setup();

    await stores.optOuts.insertOrGet(OptOut.create({
      id: 'opt-1',
      accountId: 'acct_1',
      channel: 'sms',
      recipient: '+5511987654321',
      createdAt: NOW,
    }));

    const result = await submit();

    expect(result.response.body).toBe('{"id":"msg-1","status":"rejected"}');

    expect((await stores.messages.findById(
      'acct_1',
      'msg-1',
    ))?.events.at(-1)).toEqual({
      type: 'rejected',
      at: NOW,
      attempt: null,
      provider: null,
      reason: 'opted_out',
    });

    expect(stores.outbox.entries).toEqual([]);
  });

  it('rolls everything back when the response cannot be prepared', async () => {
    const {
      submit,
      unitOfWork,
      stores,
    } = setup();

    await expect(submit({
      respond: () => {
        throw new Error('serialization failed');
      },
    })).rejects.toThrow('serialization failed');

    expect(unitOfWork.commits).toBe(0);
    expect(stores.messages.messages.size).toBe(0);
    expect(stores.outbox.entries).toEqual([]);

    expect(await stores.idempotency.find(
      'acct_1',
      'key-1',
    )).toBeNull();

    expect((await submit()).replayed).toBe(false);
  });

  it.each([
    [
      'an empty key',
      { idempotencyKey: '' },
      InvalidIdempotencyKeyError,
    ],
    [
      'a recipient that does not parse',
      {
        submission: {
          ...SMS,
          recipient: 'not a number',
        },
      },
      InvalidRecipientError,
    ],
  ])('refuses %s before opening a transaction', async (
    _case,
    input: Partial<SubmitMessageInput>,
    error,
  ) => {
    const {
      submit,
      stores,
    } = setup();

    await expect(submit(input)).rejects.toThrow(error);
    expect(stores.messages.messages.size).toBe(0);
  });
});

describe('getMessage', () => {
  it('finds the account’s message and refuses another account’s with not_found', async () => {
    const {
      submit,
      stores,
    } = setup();

    await submit();

    expect(await getMessage(
      stores.messages,
      'acct_1',
      'msg-1',
    )).toMatchObject({ id: 'msg-1' });

    const refusal = getMessage(
      stores.messages,
      'acct_2',
      'msg-1',
    );

    await expect(refusal).rejects.toThrow(ApplicationError);
    await expect(refusal).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('listMessageEvents', () => {
  it('reads one more event than the page and gives the seq of its last as next', async () => {
    const {
      submit,
      stores,
    } = setup();

    await submit();

    const first = await listMessageEvents(
      stores.messages,
      'acct_1',
      'msg-1',
      { limit: 1 },
    );

    expect(first.events.map((event) => event.type)).toEqual(['accepted']);
    expect(first.next).toBe(1);

    const second = await listMessageEvents(
      stores.messages,
      'acct_1',
      'msg-1',
      {
        after: 1,
        limit: 1,
      },
    );

    expect(second.events.map((event) => event.type)).toEqual(['queued']);
    expect(second.next).toBeNull();
  });

  it('refuses another account’s message with not_found', async () => {
    const {
      submit,
      stores,
    } = setup();

    await submit();

    await expect(listMessageEvents(
      stores.messages,
      'acct_2',
      'msg-1',
      { limit: 10 },
    )).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('listMessages', () => {
  it('pages newest first, with the cursor of the last message while more follow', async () => {
    const {
      submit,
      stores,
    } = setup();

    await submit();
    await submit({ idempotencyKey: 'key-2' });
    await submit({ idempotencyKey: 'key-3' });

    const first = await listMessages(
      stores.messages,
      {
        accountId: 'acct_1',
        limit: 2,
      },
    );

    expect(first.messages.map((message) => message.id)).toEqual([
      'msg-3',
      'msg-2',
    ]);

    expect(first.next).toEqual({
      createdAt: NOW,
      id: 'msg-2',
    });

    const second = await listMessages(
      stores.messages,
      {
        accountId: 'acct_1',
        limit: 2,
        ...(first.next === null ? {} : { before: first.next }),
      },
    );

    expect(second.messages.map((message) => message.id)).toEqual(['msg-1']);
    expect(second.next).toBeNull();
  });
});

describe('submitMessage with webhook ids', () => {
  it('reads no webhook when the message names none', async () => {
    const {
      submit,
      webhooks,
    } = setup();

    await webhooks.add(
      'wh-1',
      'acct_1',
    );

    await submit();

    expect(webhooks.reads).toEqual([]);
  });

  it('stores the named ids, in order, after one read of the webhooks before the transaction', async () => {
    const {
      submit,
      webhooks,
      stores,
    } = setup();

    await webhooks.add(
      'wh-1',
      'acct_1',
    );

    await webhooks.add(
      'wh-2',
      'acct_1',
    );

    await submit({
      submission: {
        ...SMS,
        webhookIds: [
          'wh-2',
          'wh-1',
        ],
      },
    });

    expect(webhooks.reads).toEqual([false]);

    expect((await stores.messages.findById(
      'acct_1',
      'msg-1',
    ))?.webhookIds).toEqual([
      'wh-2',
      'wh-1',
    ]);
  });

  it.each([
    [
      'unknown',
      'wh-9',
    ],
    [
      'of another account',
      'wh-other',
    ],
    [
      'deleted',
      'wh-deleted',
    ],
    [
      'disabled',
      'wh-disabled',
    ],
  ])('refuses an id that is %s with unknown_webhook at its position, writing nothing', async (
    _case,
    id,
  ) => {
    const {
      submit,
      webhooks,
      stores,
    } = setup();

    await webhooks.add(
      'wh-1',
      'acct_1',
    );

    await webhooks.add(
      'wh-other',
      'acct_2',
    );

    await webhooks.add(
      'wh-deleted',
      'acct_1',
      'deleted',
    );

    await webhooks.add(
      'wh-disabled',
      'acct_1',
      'disabled',
    );

    const submission = submit({
      submission: {
        ...SMS,
        webhookIds: [
          'wh-1',
          id,
        ],
      },
    });

    await expect(submission).rejects.toBeInstanceOf(UnknownWebhookError);

    await expect(submission).rejects.toMatchObject({
      code: 'unknown_webhook',
      field: 'webhookIds/1',
    });

    expect(await stores.messages.list({
      accountId: 'acct_1',
      limit: 10,
    })).toEqual([]);

    expect(await stores.idempotency.find(
      'acct_1',
      'key-1',
    )).toBeNull();
  });

  it('replays the same key and ids, and refuses the key with other ids', async () => {
    const {
      submit,
      webhooks,
    } = setup();

    await webhooks.add(
      'wh-1',
      'acct_1',
    );

    await webhooks.add(
      'wh-2',
      'acct_1',
    );

    const withIds = {
      ...SMS,
      webhookIds: ['wh-1'],
    };

    const first = await submit({ submission: withIds });
    const again = await submit({ submission: withIds });

    expect(again).toEqual({
      response: first.response,
      replayed: true,
    });

    await expect(submit({
      submission: {
        ...SMS,
        webhookIds: ['wh-2'],
      },
    })).rejects.toBeInstanceOf(IdempotencyKeyReusedError);

    await expect(submit()).rejects.toBeInstanceOf(IdempotencyKeyReusedError);
  });
});

describe('findUnknownWebhook', () => {
  const webhook = (
    id: string,
    enabled: boolean,
  ) => Webhook.create({
    id,
    accountId: 'acct_1',
    url: 'https://hooks.example.com/a',
    events: null,
    enabled,
    secret: 'whsec_test',
    now: NOW,
    allowLocalhost: false,
  });

  it('returns null when every id is an enabled webhook', () => {
    expect(findUnknownWebhook(
      [
        'wh-2',
        'wh-1',
      ],
      [
        webhook(
          'wh-1',
          true,
        ),
        webhook(
          'wh-2',
          true,
        ),
      ],
    )).toBeNull();
  });

  it('returns the first id that is missing or disabled, with its position', () => {
    const live = [
      webhook(
        'wh-1',
        true,
      ),
      webhook(
        'wh-2',
        false,
      ),
    ];

    expect(findUnknownWebhook(
      [
        'wh-1',
        'wh-2',
        'wh-3',
      ],
      live,
    )).toEqual({
      id: 'wh-2',
      index: 1,
    });

    expect(findUnknownWebhook(
      ['wh-3'],
      [],
    )).toEqual({
      id: 'wh-3',
      index: 0,
    });
  });
});

describe('messageUseCases', () => {
  it('binds the lists to the repository', async () => {
    const unitOfWork = new InMemorySubmissionUnitOfWork();

    const useCases = messageUseCases({
      ...testWebhookFanOut(),
      unitOfWork,
      messages: unitOfWork.stores.messages,
      clock: new FakeClock(NOW),
      ids: sequentialIds('msg'),
      webhooks: watchedWebhooks(unitOfWork).repository,
    });

    await useCases.submit({
      accountId: 'acct_1',
      idempotencyKey: 'key-1',
      submission: SMS,
      respond,
    });

    expect((await useCases.list({
      accountId: 'acct_1',
      limit: 10,
    })).messages).toHaveLength(1);

    expect((await useCases.listEvents(
      'acct_1',
      'msg-1',
      { limit: 10 },
    )).events).toHaveLength(2);
  });
});
