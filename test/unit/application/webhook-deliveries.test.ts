import { describe, expect, it, vi } from 'vitest';
import { Bulkheads } from '../../../src/application/bulkheads.js';
import { deliverMessages, type DeliveryDependencies } from '../../../src/application/deliver-message.js';
import { messageBatchUseCases } from '../../../src/application/message-batches.js';
import { submitMessage, type MessageSubmission } from '../../../src/application/messages.js';
import type { ClaimedDelivery, PreparedResponse } from '../../../src/application/ports.js';
import { receiveProviderCallback } from '../../../src/application/provider-callbacks.js';
import type { Message } from '../../../src/domain/message.js';
import { createRoutePlan } from '../../../src/domain/routing.js';
import { Webhook } from '../../../src/domain/webhook.js';
import { hmacCallbackSignatures } from '../../../src/infrastructure/hmac-callback-signatures.js';
import { FakeClock, sequentialIds, testWebhookFanOut } from '../../support/fakes.js';
import { InMemoryBreakerStore } from '../../support/in-memory-breaker-store.js';
import { InMemoryDeliveryUnitOfWork } from '../../support/in-memory-delivery.js';
import type { InMemoryWebhookRepository } from '../../support/in-memory-repositories.js';
import { InMemorySubmissionUnitOfWork } from '../../support/in-memory-submission.js';
import type { StoredWebhookDelivery } from '../../support/in-memory-webhook-deliveries.js';
import { ACCEPTED_AT, newMessage } from '../../support/messages.js';
import { ScriptedProvider } from '../../support/scripted-provider.js';

const ACCOUNT_ID = 'acct_1';
const NOW = new Date('2026-12-07T10:00:00.000Z');

const SMS: MessageSubmission = {
  channel: 'sms',
  recipient: '+55 11 98765-4321',
  content: { text: 'Your code is 1234' },
};

const RESPONSE: PreparedResponse = {
  status: 201,
  headers: {},
  body: '{}',
};

/** What a stored webhook may be besides enabled, live and subscribed to every event. */
interface WebhookShape {
  readonly accountId?: string;
  readonly events?: readonly string[];
  readonly state?: 'disabled' | 'deleted';
}

/** Stores a webhook in `repository`, enabled and subscribed to every event unless `shape` says otherwise. */
async function addWebhook(
  repository: InMemoryWebhookRepository,
  id: string,
  shape: WebhookShape = {},
): Promise<void> {
  const accountId = shape.accountId ?? ACCOUNT_ID;

  await repository.create(
    Webhook.create({
      id,
      accountId,
      url: `https://hooks.example.com/${id}`,
      events: shape.events ?? null,
      enabled: shape.state !== 'disabled',
      secret: `whsec_${id}`,
      now: NOW,
      allowLocalhost: false,
    }),
    10,
  );

  if (shape.state === 'deleted') {
    await repository.delete({
      accountId,
      id,
      expectedVersion: 1,
      now: NOW,
    });
  }
}

/** The webhook and the event type of each delivery, as `webhook event`, in the order they were written. */
function routes(rows: readonly StoredWebhookDelivery[]): string[] {
  return rows.map((row) => `${row.webhookId} ${row.eventType}`);
}

/** A submission unit of work whose scope reads the webhooks the use case checks. */
function submission() {
  const unitOfWork = new InMemorySubmissionUnitOfWork();
  const fanOut = testWebhookFanOut();

  const dependencies = {
    ...fanOut,
    unitOfWork,
    clock: new FakeClock(NOW),
    ids: sequentialIds('id'),
    webhooks: unitOfWork.stores.webhooks,
  };

  return {
    unitOfWork,
    fanOut,
    dependencies,
    webhooks: unitOfWork.stores.webhooks,
    rows: () => unitOfWork.stores.webhookDeliveries.rows,
    submit: (webhookIds?: string[]) => submitMessage(
      dependencies,
      {
        accountId: ACCOUNT_ID,
        idempotencyKey: 'key-1',
        submission: {
          ...SMS,
          ...(webhookIds === undefined ? {} : { webhookIds }),
        },
        respond: () => RESPONSE,
      },
    ),
  };
}

describe('submitMessage, writing webhook deliveries', () => {
  it('writes deliveries only for the one webhook the message names, one per event, each event with its own id', async () => {
    const subject = submission();

    await addWebhook(
      subject.webhooks,
      'wh-a',
    );

    await addWebhook(
      subject.webhooks,
      'wh-b',
    );

    await subject.submit(['wh-b']);

    const rows = subject.rows();

    expect(routes(rows)).toEqual([
      'wh-b message.accepted',
      'wh-b message.queued',
    ]);

    expect(new Set(rows.map((row) => row.eventId)).size).toBe(2);

    for (const row of rows) {
      expect(row).toMatchObject({
        accountId: ACCOUNT_ID,
        messageId: 'id-1',
        messageCreatedAt: NOW,
        availableAt: NOW,
        createdAt: NOW,
        status: 'pending',
        attempts: 0,
      });

      expect(row.payload).toMatchObject({
        id: row.eventId,
        event: row.eventType,
        created_at: NOW.toISOString(),
        data: {
          message: {
            id: 'id-1',
            status: 'queued',
            webhook_ids: ['wh-b'],
          },
        },
      });
    }
  });

  it('writes, when the message names none, one delivery per enabled webhook of the account subscribed to the event, sharing the event id', async () => {
    const subject = submission();

    await addWebhook(
      subject.webhooks,
      'wh-all',
    );

    await addWebhook(
      subject.webhooks,
      'wh-queued',
      { events: ['message.queued'] },
    );

    await addWebhook(
      subject.webhooks,
      'wh-disabled',
      { state: 'disabled' },
    );

    await addWebhook(
      subject.webhooks,
      'wh-deleted',
      { state: 'deleted' },
    );

    await addWebhook(
      subject.webhooks,
      'wh-other',
      { accountId: 'acct_2' },
    );

    await subject.submit();

    const rows = subject.rows();

    expect(routes(rows)).toEqual([
      'wh-all message.accepted',
      'wh-all message.queued',
      'wh-queued message.queued',
    ]);

    expect(rows[1]?.eventId).toBe(rows[2]?.eventId);
    expect(rows[1]?.id).not.toBe(rows[2]?.id);
    expect(subject.fanOut.metrics.count('webhook_skipped')).toBe(0);
  });

  it('applies the events filter of a named webhook', async () => {
    const subject = submission();

    await addWebhook(
      subject.webhooks,
      'wh-rejected',
      { events: ['message.rejected'] },
    );

    await addWebhook(
      subject.webhooks,
      'wh-queued',
      { events: ['message.queued'] },
    );

    await subject.submit([
      'wh-rejected',
      'wh-queued',
    ]);

    expect(routes(subject.rows())).toEqual(['wh-queued message.queued']);
  });

  it('writes nothing and reads no webhook in the transaction when the account has none, and nothing when the transaction rolls back', async () => {
    const subject = submission();

    await subject.submit();

    expect(subject.rows()).toEqual([]);

    await addWebhook(
      subject.webhooks,
      'wh-a',
    );

    await expect(submitMessage(
      subject.dependencies,
      {
        accountId: ACCOUNT_ID,
        idempotencyKey: 'key-2',
        submission: SMS,
        respond: () => {
          throw new Error('cannot serialize');
        },
      },
    )).rejects.toThrow('cannot serialize');

    expect(subject.rows()).toEqual([]);
  });
});

describe('submitBatch, writing webhook deliveries', () => {
  it('writes the deliveries of every new message after one read of the webhooks, whatever the number of messages', async () => {
    const subject = submission();

    await addWebhook(
      subject.webhooks,
      'wh-a',
      { events: ['message.queued'] },
    );

    const liveOf = vi.spyOn(
      subject.webhooks,
      'liveOf',
    );

    const useCases = messageBatchUseCases({
      ...subject.dependencies,
      batches: subject.unitOfWork.stores.batches,
    });

    await useCases.submit({
      accountId: ACCOUNT_ID,
      idempotencyKey: 'batch-key',
      items: [
        { submission: SMS },
        { submission: SMS },
        { submission: SMS },
      ],
      respondMessage: () => RESPONSE,
      respondBatch: () => RESPONSE,
    });

    const rows = subject.rows();

    expect(liveOf).toHaveBeenCalledTimes(1);

    expect(routes(rows)).toEqual(Array.from(
      { length: 3 },
      () => 'wh-a message.queued',
    ));

    expect(new Set(rows.map((row) => row.messageId)).size).toBe(3);
    expect(new Set(rows.map((row) => row.eventId)).size).toBe(3);
  });
});

/** A delivery unit of work with SMS messages to deliver through one scripted provider. */
function delivery() {
  const unitOfWork = new InMemoryDeliveryUnitOfWork();

  const provider = new ScriptedProvider(
    'sms_primary',
    'sms',
  );

  const fanOut = testWebhookFanOut();

  const dependencies: DeliveryDependencies = {
    unitOfWork,
    providers: new Map([
      [
        provider.name,
        provider,
      ],
    ]),
    routePlans: new Map([
      [
        'sms',
        createRoutePlan(
          'sms',
          [provider.name],
        ),
      ],
    ]),
    clock: new FakeClock(ACCEPTED_AT),
    breakers: new InMemoryBreakerStore({
      failureThreshold: Number.MAX_SAFE_INTEGER,
      windowMs: 1000,
      cooldownMs: 1000,
    }),
    onBreakersUnavailable: () => undefined,
    bulkheads: new Bulkheads(new Map()),
    bulkheadRetryDelayMs: 200,
    retryPolicy: {
      baseDelayMs: 1000,
      maxDelayMs: 60_000,
      maxAttempts: 3,
    },
    messageTtlSeconds: 3600,
    random: () => 0.5,
    failureRetryDelayMs: 5000,
    onDeliveryFailed: () => undefined,
    ...fanOut,
  };

  return {
    unitOfWork,
    fanOut,
    webhooks: unitOfWork.webhooks,
    rows: () => unitOfWork.webhookDeliveries.rows,
    /** Stores queued messages and delivers them as one claimed batch. */
    deliver: async (messages: readonly Message[]) => {
      for (const message of messages) {
        unitOfWork.add(message);
      }

      const claimed: ClaimedDelivery[] = messages.map((message) => ({
        messageId: message.id,
        messageCreatedAt: message.acceptedAt,
        partitionKey: message.accountId,
        attempts: 0,
        leaseExpiresAt: new Date(ACCEPTED_AT.getTime() + 30_000),
      }));

      return deliverMessages(
        dependencies,
        claimed,
      );
    },
  };
}

describe('deliverMessages, writing webhook deliveries', () => {
  it('writes the deliveries of both phases, sending then sent, in each phase\'s transaction', async () => {
    const subject = delivery();

    await addWebhook(
      subject.webhooks,
      'wh-a',
    );

    const commits: number[] = [];
    const stored = subject.rows();

    const message = newMessage(
      ACCOUNT_ID,
      { id: 'msg-1' },
    );

    const push = stored.push.bind(stored);

    vi.spyOn(
      stored,
      'push',
    ).mockImplementation((...rows) => {
      commits.push(rows.length);

      return push(...rows);
    });

    await subject.deliver([message]);

    expect(routes(subject.rows())).toEqual([
      'wh-a message.sending',
      'wh-a message.sent',
    ]);

    // One commit per phase, each with the delivery of its own event.
    expect(commits).toEqual([
      1,
      1,
    ]);

    expect(subject.rows()[1]?.payload.data.message).toMatchObject({
      id: 'msg-1',
      status: 'sent',
      attempts: 1,
    });
  });

  it('skips the named webhooks that are disabled or deleted, counting and reporting each at each event', async () => {
    const subject = delivery();

    await addWebhook(
      subject.webhooks,
      'wh-live',
    );

    await addWebhook(
      subject.webhooks,
      'wh-disabled',
      { state: 'disabled' },
    );

    await addWebhook(
      subject.webhooks,
      'wh-deleted',
      { state: 'deleted' },
    );

    const message = newMessage(
      ACCOUNT_ID,
      {
        id: 'msg-1',
        draft: {
          webhookIds: [
            'wh-disabled',
            'wh-deleted',
            'wh-live',
          ],
        },
      },
    );

    await subject.deliver([message]);

    expect(routes(subject.rows())).toEqual([
      'wh-live message.sending',
      'wh-live message.sent',
    ]);

    expect(subject.fanOut.metrics.count('webhook_skipped')).toBe(4);

    expect(subject.fanOut.skips).toEqual([
      {
        webhookId: 'wh-disabled',
        messageId: 'msg-1',
        eventType: 'message.sending',
        reason: 'disabled',
      },
      {
        webhookId: 'wh-deleted',
        messageId: 'msg-1',
        eventType: 'message.sending',
        reason: 'deleted',
      },
      {
        webhookId: 'wh-disabled',
        messageId: 'msg-1',
        eventType: 'message.sent',
        reason: 'disabled',
      },
      {
        webhookId: 'wh-deleted',
        messageId: 'msg-1',
        eventType: 'message.sent',
        reason: 'deleted',
      },
    ]);
  });

  it('reads the webhooks once per transaction for a batch of messages of several accounts, each message reaching only its account\'s', async () => {
    const subject = delivery();

    await addWebhook(
      subject.webhooks,
      'wh-1',
    );

    await addWebhook(
      subject.webhooks,
      'wh-2',
      { accountId: 'acct_2' },
    );

    const liveOf = vi.spyOn(
      subject.webhooks,
      'liveOf',
    );

    await subject.deliver([
      newMessage(
        ACCOUNT_ID,
        { id: 'msg-1' },
      ),
      newMessage(
        'acct_2',
        { id: 'msg-2' },
      ),
      newMessage(
        ACCOUNT_ID,
        { id: 'msg-3' },
      ),
    ]);

    expect(liveOf).toHaveBeenCalledTimes(2);

    expect(liveOf.mock.calls.map(([accountIds]) => [...accountIds].toSorted((
      left,
      right,
    ) => left.localeCompare(right)))).toEqual([
      [
        ACCOUNT_ID,
        'acct_2',
      ],
      [
        ACCOUNT_ID,
        'acct_2',
      ],
    ]);

    expect(subject.rows().map((row) => `${row.messageId} ${row.webhookId} ${row.eventType}`)).toEqual([
      'msg-1 wh-1 message.sending',
      'msg-2 wh-2 message.sending',
      'msg-3 wh-1 message.sending',
      'msg-1 wh-1 message.sent',
      'msg-2 wh-2 message.sent',
      'msg-3 wh-1 message.sent',
    ]);
  });

  it('reads no webhook when no message of the batch moved', async () => {
    const subject = delivery();

    const liveOf = vi.spyOn(
      subject.webhooks,
      'liveOf',
    );

    const message = newMessage(
      ACCOUNT_ID,
      { id: 'msg-1' },
    );

    message.startAttempt(
      ACCEPTED_AT,
      'sms_primary',
    );

    message.markSent(
      ACCEPTED_AT,
      'sms_primary_1',
    );

    await subject.deliver([message]);

    expect(liveOf).not.toHaveBeenCalled();
    expect(subject.rows()).toEqual([]);
  });
});

describe('receiveProviderCallback, writing webhook deliveries', () => {
  it('writes the delivery of the delivered event in the transaction that records it', async () => {
    const unitOfWork = new InMemoryDeliveryUnitOfWork();
    const fanOut = testWebhookFanOut();
    const secret = 'use-case-callback-secret-of-32-chars';
    const now = new Date('2026-12-07T10:05:00.000Z');

    await addWebhook(
      unitOfWork.webhooks,
      'wh-a',
      { events: ['message.delivered'] },
    );

    const message = newMessage(
      ACCOUNT_ID,
      { id: 'msg-1' },
    );

    message.startAttempt(
      ACCEPTED_AT,
      'sms_primary',
    );

    message.markSent(
      ACCEPTED_AT,
      'sms_primary_1',
    );

    unitOfWork.add(message);

    const rawBody = '{"provider_message_id":"sms_primary_1","status":"delivered"}';
    const timestamp = now.getTime() / 1000;

    await receiveProviderCallback(
      {
        ...fanOut,
        unitOfWork,
        signatures: hmacCallbackSignatures,
        clock: new FakeClock(now),
        callbackSecrets: new Map([
          [
            'sms_primary',
            secret,
          ],
        ]),
        timestampToleranceSeconds: 300,
      },
      {
        provider: 'sms_primary',
        timestamp: String(timestamp),
        signature: hmacCallbackSignatures.sign(
          secret,
          timestamp,
          rawBody,
        ),
        rawBody,
        report: {
          providerMessageId: 'sms_primary_1',
          status: 'delivered',
        },
      },
    );

    const rows = unitOfWork.webhookDeliveries.rows;

    expect(routes(rows)).toEqual(['wh-a message.delivered']);

    expect(rows[0]).toMatchObject({
      id: 'evt-2',
      eventId: 'evt-1',
      createdAt: now,
    });

    expect(rows[0]?.payload).toMatchObject({
      id: 'evt-1',
      created_at: now.toISOString(),
      data: { message: { status: 'delivered' } },
    });
  });
});
