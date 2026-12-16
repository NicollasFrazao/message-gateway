import { describe, expect, it } from 'vitest';
import { Bulkheads } from '../../../src/application/bulkheads.js';
import type { DeliveryDependencies } from '../../../src/application/deliver-message.js';
import { deliverOne, FAILURE_RETRY_DELAY_MS } from '../../support/deliver-one.js';
import type { ClaimedDelivery, ProviderResponse } from '../../../src/application/ports.js';
import type { MessageDraft } from '../../../src/domain/message.js';
import { createRoutePlan } from '../../../src/domain/routing.js';
import { FakeClock, testWebhookFanOut } from '../../support/fakes.js';
import { InMemoryBreakerStore } from '../../support/in-memory-breaker-store.js';
import { InMemoryDeliveryUnitOfWork } from '../../support/in-memory-delivery.js';
import { ACCEPTED_AT, newMessage } from '../../support/messages.js';
import { ScriptedProvider } from '../../support/scripted-provider.js';

const TRANSIENT: ProviderResponse = {
  kind: 'transient_error',
  reason: 'simulated_transient_failure',
};

/** What a test may change of the setup. */
interface Scenario {
  primary?: readonly ProviderResponse[];
  backup?: readonly ProviderResponse[];
  draft?: Partial<MessageDraft>;
  maxAttempts?: number;
  messageTtlSeconds?: number;
  random?: () => number;
}

/** A queued SMS in an in-memory store, two scripted SMS providers, and the claim of its outbox row. */
function setup(scenario: Scenario = {}) {
  const unitOfWork = new InMemoryDeliveryUnitOfWork();

  const primary = new ScriptedProvider(
    'sms_primary',
    'sms',
    scenario.primary,
  );

  const backup = new ScriptedProvider(
    'sms_backup',
    'sms',
    scenario.backup,
  );

  const clock = new FakeClock(ACCEPTED_AT);

  const message = newMessage(
    'acct-1',
    { draft: scenario.draft ?? {} },
  );

  unitOfWork.add(message);

  const dependencies: DeliveryDependencies = {
    unitOfWork,
    providers: new Map([
      [
        primary.name,
        primary,
      ],
      [
        backup.name,
        backup,
      ],
    ]),
    routePlans: new Map([
      [
        'sms',
        createRoutePlan(
          'sms',
          [
            primary.name,
            backup.name,
          ],
        ),
      ],
    ]),
    clock,
    // Breakers that never open: the routing and failover rules alone, which
    // deliver-message-breakers.test.ts adds the breakers to.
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
      maxAttempts: scenario.maxAttempts ?? 3,
    },
    messageTtlSeconds: scenario.messageTtlSeconds ?? 3600,
    random: scenario.random ?? (() => 0.5),
    failureRetryDelayMs: FAILURE_RETRY_DELAY_MS,
    ...testWebhookFanOut(),
    onDeliveryFailed: () => undefined,
  };

  const delivery: ClaimedDelivery = {
    messageId: message.id,
    messageCreatedAt: message.acceptedAt,
    partitionKey: 'acct-1',
    attempts: 0,
    leaseExpiresAt: new Date(ACCEPTED_AT.getTime() + 30_000),
  };

  return {
    unitOfWork,
    primary,
    backup,
    clock,
    message,
    deliver: () => deliverOne(
      dependencies,
      delivery,
    ),
    dependencies,
    stored: () => {
      const record = unitOfWork.find(message.id);

      if (record === undefined) {
        throw new Error('the message is gone');
      }

      return record;
    },
    types: () => unitOfWork.find(message.id)?.events.map((event) => event.type),
  };
}

describe('deliverMessages, one delivery at a time', () => {
  it('starts an attempt, sends it with the key messageId:attempt, and marks the message sent with the provider message id', async () => {
    const {
      deliver,
      primary,
      backup,
      message,
      stored,
      types,
    } = setup();

    expect(await deliver()).toEqual({ kind: 'ack' });

    expect(primary.calls).toEqual([
      {
        messageId: message.id,
        idempotencyKey: `${message.id}:1`,
        channel: 'sms',
        recipient: '+5511987654321',
        content: message.content,
      },
    ]);

    expect(backup.calls).toEqual([]);

    expect(stored().snapshot).toMatchObject({
      status: 'sent',
      attempts: 1,
      lastProvider: 'sms_primary',
      providerMessageId: `sms_primary-${message.id}:1`,
    });

    expect(types()).toEqual([
      'accepted',
      'queued',
      'sending',
      'sent',
    ]);
  });

  it('retries a transient error at the backoff time on the next provider, then marks the message sent', async () => {
    const {
      deliver,
      primary,
      backup,
      clock,
      message,
      stored,
      types,
    } = setup({ primary: [TRANSIENT] });

    expect(await deliver()).toEqual({
      kind: 'retry_later',
      at: new Date(ACCEPTED_AT.getTime() + 500),
    });

    expect(stored().snapshot.status).toBe('queued');

    clock.advance(500);

    expect(await deliver()).toEqual({ kind: 'ack' });

    expect(primary.calls.map((call) => call.idempotencyKey)).toEqual([`${message.id}:1`]);
    expect(backup.calls.map((call) => call.idempotencyKey)).toEqual([`${message.id}:2`]);
    expect(stored().snapshot.providerMessageId).toBe(`sms_backup-${message.id}:2`);

    expect(types()).toEqual([
      'accepted',
      'queued',
      'sending',
      'queued',
      'sending',
      'sent',
    ]);

    expect(stored().events[3]).toMatchObject({
      type: 'queued',
      attempt: 1,
      provider: 'sms_primary',
      reason: 'transient_error',
    });

    expect(stored().snapshot).toMatchObject({
      status: 'sent',
      attempts: 2,
      lastProvider: 'sms_backup',
    });
  });

  it('acknowledges a redelivered sent message without calling a provider again', async () => {
    const {
      deliver,
      primary,
      types,
    } = setup();

    await deliver();

    // A crash after the sent commit but before the ack: the row comes back.
    expect(await deliver()).toEqual({ kind: 'ack' });

    expect(primary.calls).toHaveLength(1);

    expect(types()).toEqual([
      'accepted',
      'queued',
      'sending',
      'sent',
    ]);
  });

  it('makes an attempt a crash left sending again with the same key, which the provider does not send twice', async () => {
    const {
      deliver,
      primary,
      message,
      types,
    } = setup();

    primary.beforeAnswer = () => {
      primary.beforeAnswer = () => Promise.resolve();

      return Promise.reject(new Error('the worker crashed during the call'));
    };

    await expect(deliver()).rejects.toThrow('the worker crashed during the call');

    expect(await deliver()).toEqual({ kind: 'ack' });

    expect(primary.calls.map((call) => call.idempotencyKey)).toEqual([
      `${message.id}:1`,
      `${message.id}:1`,
    ]);

    expect(primary.sends).toEqual([`${message.id}:1`]);

    expect(types()).toEqual([
      'accepted',
      'queued',
      'sending',
      'sent',
    ]);
  });

  it('fails the message on a permanent error, without retrying', async () => {
    const {
      deliver,
      backup,
      stored,
    } = setup({
      primary: [
        {
          kind: 'permanent_error',
          reason: 'invalid_number',
        },
      ],
    });

    expect(await deliver()).toEqual({ kind: 'ack' });
    expect(backup.calls).toEqual([]);

    expect(stored().events.at(-1)).toMatchObject({
      type: 'failed',
      attempt: 1,
      reason: 'permanent_error',
    });
  });

  it('fails the message once its attempts are exhausted', async () => {
    const {
      deliver,
      clock,
      stored,
    } = setup({
      primary: [
        TRANSIENT,
        TRANSIENT,
      ],
      backup: [TRANSIENT],
    });

    for (let attempt = 1; attempt < 3; attempt += 1) {
      expect((await deliver()).kind).toBe('retry_later');
      clock.advance(60_000);
    }

    expect(await deliver()).toEqual({ kind: 'ack' });

    expect(stored().snapshot).toMatchObject({
      status: 'failed',
      attempts: 3,
    });

    expect(stored().events.at(-1)).toMatchObject({
      type: 'failed',
      attempt: 3,
      reason: 'attempts_exhausted',
    });
  });

  it('fails the message as expired when its retry would land after the deadline', async () => {
    const {
      deliver,
      clock,
      stored,
    } = setup({
      primary: [{ kind: 'timeout' }],
      messageTtlSeconds: 1,
      random: () => 0.999,
    });

    clock.advance(500);

    expect(await deliver()).toEqual({ kind: 'ack' });

    expect(stored().events.at(-1)).toMatchObject({
      type: 'failed',
      reason: 'expired',
    });
  });

  it('fails a queued message whose deadline has passed, without calling a provider', async () => {
    const {
      deliver,
      clock,
      primary,
      types,
      stored,
    } = setup({ messageTtlSeconds: 60 });

    clock.advance(60_000);

    expect(await deliver()).toEqual({ kind: 'ack' });
    expect(primary.calls).toEqual([]);

    expect(types()).toEqual([
      'accepted',
      'queued',
      'failed',
    ]);

    expect(stored().events.at(-1)?.reason).toBe('expired');
  });

  it('counts the deadline of a scheduled message from its schedule', async () => {
    const {
      deliver,
      clock,
      stored,
    } = setup({
      draft: { scheduledAt: new Date(ACCEPTED_AT.getTime() + 7_200_000) },
      messageTtlSeconds: 3600,
    });

    clock.advance(7_200_000 + 1_800_000);

    expect(await deliver()).toEqual({ kind: 'ack' });
    expect(stored().snapshot.status).toBe('sent');
  });

  it('keeps a rate-limited attempt sending and makes it again, with the same key, when the provider takes calls', async () => {
    const retryAt = new Date(ACCEPTED_AT.getTime() + 2000);

    const {
      deliver,
      clock,
      primary,
      message,
      stored,
      types,
    } = setup({
      primary: [
        {
          kind: 'rate_limited',
          retryAt,
        },
      ],
    });

    expect(await deliver()).toEqual({
      kind: 'retry_later',
      at: retryAt,
    });

    expect(stored().snapshot).toMatchObject({
      status: 'sending',
      attempts: 1,
    });

    clock.advance(2000);

    expect(await deliver()).toEqual({ kind: 'ack' });

    expect(primary.calls.map((call) => call.idempotencyKey)).toEqual([
      `${message.id}:1`,
      `${message.id}:1`,
    ]);

    expect(types()).toEqual([
      'accepted',
      'queued',
      'sending',
      'sent',
    ]);
  });

  it('fails the message as expired when the provider takes calls again only after the deadline', async () => {
    const {
      deliver,
      stored,
    } = setup({
      primary: [
        {
          kind: 'rate_limited',
          retryAt: new Date(ACCEPTED_AT.getTime() + 61_000),
        },
      ],
      messageTtlSeconds: 60,
    });

    expect(await deliver()).toEqual({ kind: 'ack' });

    expect(stored().events.at(-1)).toMatchObject({
      type: 'failed',
      reason: 'expired',
    });
  });

  it('leaves alone a message another consumer sent while the call was in flight', async () => {
    const {
      deliver,
      primary,
      types,
    } = setup();

    primary.beforeAnswer = async () => {
      primary.beforeAnswer = () => Promise.resolve();

      // The lease ended during the call, and another consumer delivered the message.
      expect(await deliver()).toEqual({ kind: 'ack' });
    };

    expect(await deliver()).toEqual({ kind: 'ack' });
    expect(primary.sends).toHaveLength(1);

    expect(types()).toEqual([
      'accepted',
      'queued',
      'sending',
      'sent',
    ]);
  });

  it('releases the row of a message another consumer put back in the queue while the call was in flight', async () => {
    const {
      deliver,
      primary,
      stored,
    } = setup({
      primary: [
        TRANSIENT,
        TRANSIENT,
      ],
    });

    primary.beforeAnswer = async () => {
      primary.beforeAnswer = () => Promise.resolve();
      expect((await deliver()).kind).toBe('retry_later');
    };

    expect(await deliver()).toEqual({ kind: 'release' });

    expect(stored().snapshot).toMatchObject({
      status: 'queued',
      attempts: 1,
    });
  });

  it('acknowledges the row of a message the store does not have', async () => {
    const {
      dependencies,
      primary,
    } = setup();

    expect(await deliverOne(
      dependencies,
      {
        messageId: 'msg-gone',
        messageCreatedAt: ACCEPTED_AT,
        partitionKey: 'acct-1',
        attempts: 0,
        leaseExpiresAt: ACCEPTED_AT,
      },
    )).toEqual({ kind: 'ack' });

    expect(primary.calls).toEqual([]);
  });

  it('reports the failure of a delivery whose channel has no route plan, or whose provider is not configured', async () => {
    const first = setup();

    await expect(deliverOne(
      {
        ...first.dependencies,
        routePlans: new Map(),
      },
      {
        messageId: first.message.id,
        messageCreatedAt: ACCEPTED_AT,
        partitionKey: 'acct-1',
        attempts: 0,
        leaseExpiresAt: ACCEPTED_AT,
      },
    )).rejects.toThrow('no route plan for sms');

    const second = setup();

    await expect(deliverOne(
      {
        ...second.dependencies,
        providers: new Map(),
      },
      {
        messageId: second.message.id,
        messageCreatedAt: ACCEPTED_AT,
        partitionKey: 'acct-1',
        attempts: 0,
        leaseExpiresAt: ACCEPTED_AT,
      },
    )).rejects.toThrow('provider sms_primary is not configured');
  });
});

describe('deliverMessages, with a message that names its own expiry', () => {
  it('fails a queued message past its expiresAt as expired, without attempting it, though the global deadline is far', async () => {
    const {
      deliver,
      clock,
      primary,
      backup,
      types,
      stored,
    } = setup({
      draft: { expiresAt: new Date(ACCEPTED_AT.getTime() + 1000) },
      messageTtlSeconds: 3600,
    });

    clock.advance(1000);

    expect(await deliver()).toEqual({ kind: 'ack' });
    expect(primary.calls).toEqual([]);
    expect(backup.calls).toEqual([]);

    expect(types()).toEqual([
      'accepted',
      'queued',
      'failed',
    ]);

    expect(stored().events.at(-1)).toMatchObject({
      type: 'failed',
      attempt: null,
      reason: 'expired',
    });
  });

  it('attempts a queued message still before its expiresAt', async () => {
    const {
      deliver,
      clock,
      stored,
    } = setup({ draft: { expiresAt: new Date(ACCEPTED_AT.getTime() + 1000) } });

    clock.advance(999);

    expect(await deliver()).toEqual({ kind: 'ack' });
    expect(stored().snapshot.status).toBe('sent');
  });

  it('does not retry a message whose retry would land after its expiresAt, and fails it as expired', async () => {
    const {
      deliver,
      backup,
      types,
      stored,
    } = setup({
      primary: [TRANSIENT],
      draft: { expiresAt: new Date(ACCEPTED_AT.getTime() + 400) },
    });

    expect(await deliver()).toEqual({ kind: 'ack' });
    expect(backup.calls).toEqual([]);

    expect(types()).toEqual([
      'accepted',
      'queued',
      'sending',
      'failed',
    ]);

    expect(stored().events.at(-1)).toMatchObject({
      type: 'failed',
      attempt: 1,
      provider: 'sms_primary',
      reason: 'expired',
    });
  });

  it('does not fail over a retried message once its expiresAt has passed, and fails it as expired', async () => {
    const {
      deliver,
      clock,
      primary,
      backup,
      types,
      stored,
    } = setup({
      primary: [TRANSIENT],
      draft: { expiresAt: new Date(ACCEPTED_AT.getTime() + 2000) },
    });

    expect(await deliver()).toEqual({
      kind: 'retry_later',
      at: new Date(ACCEPTED_AT.getTime() + 500),
    });

    clock.advance(2000);

    expect(await deliver()).toEqual({ kind: 'ack' });
    expect(primary.calls).toHaveLength(1);
    expect(backup.calls).toEqual([]);

    expect(types()).toEqual([
      'accepted',
      'queued',
      'sending',
      'queued',
      'failed',
    ]);

    expect(stored().events.at(-1)?.reason).toBe('expired');
  });

  it('fails a rate-limited attempt as expired when the provider takes calls again only after its expiresAt', async () => {
    const {
      deliver,
      primary,
      stored,
    } = setup({
      primary: [
        {
          kind: 'rate_limited',
          retryAt: new Date(ACCEPTED_AT.getTime() + 2000),
        },
      ],
      draft: { expiresAt: new Date(ACCEPTED_AT.getTime() + 1000) },
    });

    expect(await deliver()).toEqual({ kind: 'ack' });
    expect(primary.calls).toHaveLength(1);

    expect(stored().events.at(-1)).toMatchObject({
      type: 'failed',
      reason: 'expired',
    });
  });

  it('keeps the global deadline when it comes before the message\'s expiresAt', async () => {
    const {
      deliver,
      clock,
      primary,
      stored,
    } = setup({
      draft: { expiresAt: new Date(ACCEPTED_AT.getTime() + 7_200_000) },
      messageTtlSeconds: 60,
    });

    clock.advance(60_000);

    expect(await deliver()).toEqual({ kind: 'ack' });
    expect(primary.calls).toEqual([]);
    expect(stored().events.at(-1)?.reason).toBe('expired');
  });

  it('counts the expiresAt of a scheduled message as it is, not from the schedule', async () => {
    const scheduledAt = new Date(ACCEPTED_AT.getTime() + 7_200_000);

    const {
      deliver,
      clock,
      primary,
      stored,
    } = setup({
      draft: {
        scheduledAt,
        expiresAt: new Date(scheduledAt.getTime() + 1000),
      },
      messageTtlSeconds: 3600,
    });

    clock.advance(7_200_000 + 1000);

    expect(await deliver()).toEqual({ kind: 'ack' });
    expect(primary.calls).toEqual([]);
    expect(stored().events.at(-1)?.reason).toBe('expired');
  });
});
