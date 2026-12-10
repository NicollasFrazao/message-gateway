import { describe, expect, it } from 'vitest';
import { Bulkheads } from '../../../src/application/bulkheads.js';
import type { DeliveryDependencies } from '../../../src/application/deliver-message.js';
import { deliverOne, FAILURE_RETRY_DELAY_MS } from '../../support/deliver-one.js';
import type { ClaimedDelivery, DeliveryUnitOfWork } from '../../../src/application/ports.js';
import type { MessageDraft } from '../../../src/domain/message.js';
import { createRoutePlan } from '../../../src/domain/routing.js';
import { deferred, FakeClock, nextTurn, testWebhookFanOut } from '../../support/fakes.js';
import { InMemoryBreakerStore } from '../../support/in-memory-breaker-store.js';
import { InMemoryDeliveryUnitOfWork } from '../../support/in-memory-delivery.js';
import { ACCEPTED_AT, newMessage } from '../../support/messages.js';
import { ScriptedProvider } from '../../support/scripted-provider.js';

const RETRY_DELAY_MS = 200;

const EMAIL: Partial<MessageDraft> = {
  channel: 'email',
  recipient: 'ana@example.com',
  content: {
    subject: 'Hi',
    text: 'Hello',
  },
};

/**
 * One worker with an SMS plan of `sms_primary` then `sms_backup` and an e-mail plan of `email_primary`,
 * where `sms_primary` has a bulkhead of one slot and the others none.
 */
function setup() {
  const unitOfWork = new InMemoryDeliveryUnitOfWork();
  const clock = new FakeClock(ACCEPTED_AT);

  const providers = [
    new ScriptedProvider(
      'sms_primary',
      'sms',
    ),
    new ScriptedProvider(
      'sms_backup',
      'sms',
    ),
    new ScriptedProvider(
      'email_primary',
      'email',
    ),
  ] as const;

  const bulkheads = new Bulkheads(new Map([
    [
      'sms_primary',
      1,
    ],
  ]));

  const dependencies: DeliveryDependencies = {
    unitOfWork,
    providers: new Map(providers.map((provider) => [
      provider.name,
      provider,
    ])),
    routePlans: new Map([
      [
        'sms',
        createRoutePlan(
          'sms',
          [
            'sms_primary',
            'sms_backup',
          ],
        ),
      ],
      [
        'email',
        createRoutePlan(
          'email',
          ['email_primary'],
        ),
      ],
    ]),
    clock,
    breakers: new InMemoryBreakerStore({
      failureThreshold: Number.MAX_SAFE_INTEGER,
      windowMs: 1000,
      cooldownMs: 1000,
    }),
    onBreakersUnavailable: () => undefined,
    bulkheads,
    bulkheadRetryDelayMs: RETRY_DELAY_MS,
    retryPolicy: {
      baseDelayMs: 1000,
      maxDelayMs: 60_000,
      maxAttempts: 3,
    },
    messageTtlSeconds: 3600,
    random: () => 0.5,
    failureRetryDelayMs: FAILURE_RETRY_DELAY_MS,
    ...testWebhookFanOut(),
    onDeliveryFailed: () => undefined,
  };

  /** Stores a new queued message, of the draft given, and gives the claim of its outbox row. */
  const queue = (draft: Partial<MessageDraft> = {}): ClaimedDelivery => {
    const message = newMessage(
      'acct-1',
      { draft },
    );

    unitOfWork.add(message);

    return {
      messageId: message.id,
      messageCreatedAt: message.acceptedAt,
      partitionKey: 'acct-1',
      attempts: 0,
      leaseExpiresAt: new Date(ACCEPTED_AT.getTime() + 30_000),
    };
  };

  return {
    unitOfWork,
    clock,
    providers,
    bulkheads,
    dependencies,
    queue,
  };
}

describe('deliverMessages, one delivery at a time with bulkheads', () => {
  it('releases a message whose provider is at its limit, due after the delay, untouched and without a call', async () => {
    const {
      unitOfWork,
      providers: [
        primary,
        backup,
      ],
      dependencies,
      queue,
    } = setup();

    const held = deferred<undefined>();

    primary.beforeAnswer = () => held.promise;

    const first = queue();
    const second = queue();

    const inFlight = deliverOne(
      dependencies,
      first,
    );

    await nextTurn();

    expect(await deliverOne(
      dependencies,
      second,
    )).toEqual({
      kind: 'release',
      at: new Date(ACCEPTED_AT.getTime() + RETRY_DELAY_MS),
    });

    // Not failed over to the backup: the message waits for its provider.
    expect(primary.calls.map((call) => call.messageId)).toEqual([first.messageId]);
    expect(backup.calls).toEqual([]);

    expect(unitOfWork.find(second.messageId)?.snapshot).toMatchObject({
      status: 'queued',
      attempts: 0,
      lastProvider: null,
    });

    expect(unitOfWork.find(second.messageId)?.events.map((event) => event.type)).toEqual([
      'accepted',
      'queued',
    ]);

    held.resolve(undefined);

    expect(await inFlight).toEqual({ kind: 'ack' });
  });

  it('keeps delivering the messages of other providers while one is at its limit', async () => {
    const {
      unitOfWork,
      providers: [
        primary,
        ,
        email,
      ],
      bulkheads,
      dependencies,
      queue,
    } = setup();

    const held = deferred<undefined>();

    primary.beforeAnswer = () => held.promise;

    const sms = queue();

    const inFlight = deliverOne(
      dependencies,
      sms,
    );

    await nextTurn();

    expect(bulkheads.inFlight('sms_primary')).toBe(1);

    const emails = [
      queue(EMAIL),
      queue(EMAIL),
      queue(EMAIL),
    ];

    for (const delivery of emails) {
      expect(await deliverOne(
        dependencies,
        delivery,
      )).toEqual({ kind: 'ack' });
    }

    expect(email.sends).toHaveLength(3);

    expect(emails.map((delivery) => unitOfWork.find(delivery.messageId)?.snapshot.status)).toEqual([
      'sent',
      'sent',
      'sent',
    ]);

    held.resolve(undefined);
    await inFlight;
  });

  it('gives the slot back once the call answers, so the next message of the provider is sent', async () => {
    const {
      providers: [primary],
      bulkheads,
      dependencies,
      queue,
    } = setup();

    for (const delivery of [
      queue(),
      queue(),
    ]) {
      expect(await deliverOne(
        dependencies,
        delivery,
      )).toEqual({ kind: 'ack' });
    }

    expect(primary.sends).toHaveLength(2);
    expect(bulkheads.inFlight('sms_primary')).toBe(0);
  });

  it('gives the slot back when the provider throws', async () => {
    const {
      providers: [primary],
      bulkheads,
      dependencies,
      queue,
    } = setup();

    primary.beforeAnswer = () => Promise.reject(new Error('provider unreachable'));

    await expect(deliverOne(
      dependencies,
      queue(),
    )).rejects.toThrow('provider unreachable');

    expect(bulkheads.inFlight('sms_primary')).toBe(0);
  });

  it('gives the slot back when the attempt does not commit', async () => {
    const {
      unitOfWork,
      bulkheads,
      dependencies,
      queue,
    } = setup();

    const failingCommit: DeliveryUnitOfWork = {
      run: async (work) => {
        await unitOfWork.run(work);

        throw new Error('commit failed');
      },
    };

    await expect(deliverOne(
      {
        ...dependencies,
        unitOfWork: failingCommit,
      },
      queue(),
    )).rejects.toThrow('commit failed');

    expect(bulkheads.inFlight('sms_primary')).toBe(0);
  });

  it('releases a message a crash left sending while its provider is at its limit, and resumes it with the same key once a slot is free', async () => {
    const {
      unitOfWork,
      providers: [primary],
      dependencies,
      queue,
    } = setup();

    const crashed = queue();

    primary.beforeAnswer = () => {
      primary.beforeAnswer = () => Promise.resolve();

      return Promise.reject(new Error('the worker crashed during the call'));
    };

    await expect(deliverOne(
      dependencies,
      crashed,
    )).rejects.toThrow('the worker crashed during the call');

    const held = deferred<undefined>();

    primary.beforeAnswer = () => held.promise;

    const inFlight = deliverOne(
      dependencies,
      queue(),
    );

    await nextTurn();

    expect(await deliverOne(
      dependencies,
      crashed,
    )).toEqual({
      kind: 'release',
      at: new Date(ACCEPTED_AT.getTime() + RETRY_DELAY_MS),
    });

    expect(unitOfWork.find(crashed.messageId)?.snapshot).toMatchObject({
      status: 'sending',
      attempts: 1,
    });

    held.resolve(undefined);
    await inFlight;

    primary.beforeAnswer = () => Promise.resolve();

    expect(await deliverOne(
      dependencies,
      crashed,
    )).toEqual({ kind: 'ack' });

    const crashedCalls = primary.calls.filter((call) => call.messageId === crashed.messageId);

    expect(crashedCalls.map((call) => call.idempotencyKey)).toEqual([
      `${crashed.messageId}:1`,
      `${crashed.messageId}:1`,
    ]);
  });
});
