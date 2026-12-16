import { describe, expect, it, vi } from 'vitest';
import { Bulkheads } from '../../../src/application/bulkheads.js';
import { deliverMessages, type DeliveryDependencies } from '../../../src/application/deliver-message.js';
import type { ClaimedDelivery, Provider, ProviderResponse } from '../../../src/application/ports.js';
import type { Message, MessageDraft } from '../../../src/domain/message.js';
import { createRoutePlan } from '../../../src/domain/routing.js';
import { deliverOne, FAILURE_RETRY_DELAY_MS } from '../../support/deliver-one.js';
import { FakeClock, testWebhookFanOut } from '../../support/fakes.js';
import { InMemoryBreakerStore } from '../../support/in-memory-breaker-store.js';
import { InMemoryDeliveryUnitOfWork } from '../../support/in-memory-delivery.js';
import { ACCEPTED_AT, newMessage } from '../../support/messages.js';
import { ScriptedProvider, type ScriptedAnswer } from '../../support/scripted-provider.js';

const BULKHEAD_RETRY_DELAY_MS = 200;

const TRANSIENT: ProviderResponse = {
  kind: 'transient_error',
  reason: 'simulated_transient_failure',
};

const EMAIL: Partial<MessageDraft> = {
  channel: 'email',
  recipient: 'ana@example.com',
  content: {
    subject: 'Hi',
    text: 'Hello',
  },
};

const PUSH: Partial<MessageDraft> = {
  channel: 'push',
  recipient: 'd'.repeat(64),
  content: {
    title: 'Hi',
    body: 'Hello',
  },
};

/** What a test may change of the setup. */
interface Scenario {
  /** The answers of `sms_primary`, in the order of its calls. */
  readonly primary?: readonly ScriptedAnswer[];
  /** The provider of the e-mail plan; a scripted one that accepts unless the test says otherwise. */
  readonly email?: Provider;
  /** The bulkhead limit of `sms_primary`; none unless the test says so. */
  readonly primaryLimit?: number;
  readonly messageTtlSeconds?: number;
}

/**
 * One worker over an in-memory store: an SMS plan of `sms_primary` then `sms_backup`, an e-mail plan
 * of `email_primary`, and a push plan naming `push_missing`, which no provider answers to.
 */
function setup(scenario: Scenario = {}) {
  const unitOfWork = new InMemoryDeliveryUnitOfWork();
  const clock = new FakeClock(ACCEPTED_AT);

  const primary = new ScriptedProvider(
    'sms_primary',
    'sms',
    scenario.primary,
  );

  const backup = new ScriptedProvider(
    'sms_backup',
    'sms',
  );

  const email = scenario.email ?? new ScriptedProvider(
    'email_primary',
    'email',
  );

  const breakers = new InMemoryBreakerStore({
    failureThreshold: 2,
    windowMs: 10_000,
    cooldownMs: 30_000,
  });

  const bulkheads = new Bulkheads(new Map(scenario.primaryLimit === undefined
    ? []
    : [
        [
          'sms_primary',
          scenario.primaryLimit,
        ],
      ]));

  const failures: {
    messageId: string;
    error: unknown;
  }[] = [];

  const dependencies: DeliveryDependencies = {
    unitOfWork,
    providers: new Map([
      primary,
      backup,
      email,
    ].map((provider) => [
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
      [
        'push',
        createRoutePlan(
          'push',
          ['push_missing'],
        ),
      ],
    ]),
    clock,
    breakers,
    onBreakersUnavailable: () => undefined,
    bulkheads,
    bulkheadRetryDelayMs: BULKHEAD_RETRY_DELAY_MS,
    retryPolicy: {
      baseDelayMs: 1000,
      maxDelayMs: 60_000,
      maxAttempts: 3,
    },
    messageTtlSeconds: scenario.messageTtlSeconds ?? 3600,
    random: () => 0.5,
    failureRetryDelayMs: FAILURE_RETRY_DELAY_MS,
    ...testWebhookFanOut(),
    onDeliveryFailed: (
      delivery,
      error,
    ) => {
      failures.push({
        messageId: delivery.messageId,
        error,
      });
    },
  };

  /** Stores `message` and gives the claim of its outbox row. */
  const store = (message: Message): ClaimedDelivery => {
    unitOfWork.add(message);

    return claimOf(message);
  };

  /** Stores a new queued message, of the draft given, and gives the claim of its outbox row. */
  const queue = (draft: Partial<MessageDraft> = {}): ClaimedDelivery => store(newMessage(
    'acct-1',
    { draft },
  ));

  return {
    unitOfWork,
    clock,
    primary,
    backup,
    email,
    breakers,
    bulkheads,
    failures,
    dependencies,
    store,
    queue,
    /** The stored snapshot of the message. */
    snapshotOf: (delivery: ClaimedDelivery) => unitOfWork.find(delivery.messageId)?.snapshot,
    /** The stored event types of the message, oldest first. */
    typesOf: (delivery: ClaimedDelivery) => unitOfWork.find(delivery.messageId)?.events.map((event) => event.type),
  };
}

/** The claim of the outbox row of `message`. */
function claimOf(message: Message): ClaimedDelivery {
  return {
    messageId: message.id,
    messageCreatedAt: message.acceptedAt,
    partitionKey: message.accountId,
    attempts: 0,
    leaseExpiresAt: new Date(ACCEPTED_AT.getTime() + 30_000),
  };
}

describe('deliverMessages', () => {
  it('delivers a batch of mixed outcomes in two transactions, with one verdict per delivery in the batch\'s order', async () => {
    const {
      unitOfWork,
      primary,
      store,
      queue,
      snapshotOf,
      typesOf,
      dependencies,
      failures,
    } = setup({
      primary: [
        { kind: 'accepted' },
        TRANSIENT,
        {
          kind: 'permanent_error',
          reason: 'invalid_number',
        },
      ],
    });

    const sentBefore = newMessage('acct-1');

    sentBefore.startAttempt(
      ACCEPTED_AT,
      'sms_primary',
    );

    sentBefore.markSent(
      ACCEPTED_AT,
      'sms_primary-earlier',
    );

    const deliveries = [
      queue(),
      queue(),
      queue(),
      store(sentBefore),
      claimOf(newMessage('acct-1')),
    ];

    const [
      accepted,
      retried,
      refused,
      redelivered,
    ] = deliveries as [ClaimedDelivery, ClaimedDelivery, ClaimedDelivery, ClaimedDelivery];

    const commitsBefore = unitOfWork.commits;

    expect(await deliverMessages(
      dependencies,
      deliveries,
    )).toEqual([
      { kind: 'ack' },
      {
        kind: 'retry_later',
        at: new Date(ACCEPTED_AT.getTime() + 500),
      },
      { kind: 'ack' },
      { kind: 'ack' },
      { kind: 'ack' },
    ]);

    expect(unitOfWork.commits - commitsBefore).toBe(2);

    expect(primary.calls.map((call) => call.idempotencyKey)).toEqual([
      `${accepted.messageId}:1`,
      `${retried.messageId}:1`,
      `${refused.messageId}:1`,
    ]);

    expect(snapshotOf(accepted)).toMatchObject({
      status: 'sent',
      providerMessageId: `sms_primary-${accepted.messageId}:1`,
    });

    expect(snapshotOf(retried)).toMatchObject({
      status: 'queued',
      attempts: 1,
    });

    expect(snapshotOf(refused)?.status).toBe('failed');
    expect(snapshotOf(redelivered)?.providerMessageId).toBe('sms_primary-earlier');

    expect(typesOf(accepted)).toEqual([
      'accepted',
      'queued',
      'sending',
      'sent',
    ]);

    expect(typesOf(retried)).toEqual([
      'accepted',
      'queued',
      'sending',
      'queued',
    ]);

    expect(failures).toEqual([]);
  });

  it('runs one transaction and no call for an empty batch, or one where nothing is attempted', async () => {
    const {
      unitOfWork,
      store,
      dependencies,
    } = setup();

    expect(await deliverMessages(
      dependencies,
      [],
    )).toEqual([]);

    const sent = newMessage('acct-1');

    sent.startAttempt(
      ACCEPTED_AT,
      'sms_primary',
    );

    sent.markSent(
      ACCEPTED_AT,
      'sms_primary-earlier',
    );

    const commitsBefore = unitOfWork.commits;

    expect(await deliverMessages(
      dependencies,
      [store(sent)],
    )).toEqual([{ kind: 'ack' }]);

    expect(unitOfWork.commits - commitsBefore).toBe(1);
  });

  it('retries alone a delivery whose provider throws, and one whose provider is not configured', async () => {
    const email = new ScriptedProvider(
      'email_primary',
      'email',
    );

    email.beforeAnswer = () => Promise.reject(new Error('the provider cannot be reached'));

    const {
      queue,
      snapshotOf,
      dependencies,
      failures,
      clock,
    } = setup({ email });

    clock.advance(1000);

    const deliveries = [
      queue(),
      queue(EMAIL),
      queue(PUSH),
      queue(),
    ];

    const [
      first,
      unreachable,
      unconfigured,
      last,
    ] = deliveries as [ClaimedDelivery, ClaimedDelivery, ClaimedDelivery, ClaimedDelivery];

    const retryAt = new Date(ACCEPTED_AT.getTime() + 1000 + FAILURE_RETRY_DELAY_MS);

    expect(await deliverMessages(
      dependencies,
      deliveries,
    )).toEqual([
      { kind: 'ack' },
      {
        kind: 'retry_later',
        at: retryAt,
      },
      {
        kind: 'retry_later',
        at: retryAt,
      },
      { kind: 'ack' },
    ]);

    expect(failures.map((failure) => failure.messageId)).toEqual([
      unconfigured.messageId,
      unreachable.messageId,
    ]);

    expect(failures.map((failure) => (failure.error as Error).message)).toEqual([
      'provider push_missing is not configured',
      'the provider cannot be reached',
    ]);

    // The attempts stay committed as sending, to be made again with the same key.
    expect(snapshotOf(unreachable)).toMatchObject({
      status: 'sending',
      attempts: 1,
    });

    expect(snapshotOf(unconfigured)).toMatchObject({
      status: 'sending',
      attempts: 1,
    });

    expect(snapshotOf(first)?.status).toBe('sent');
    expect(snapshotOf(last)?.status).toBe('sent');
  });

  it('retries alone a delivery whose answer does not apply to its message', async () => {
    const email: Provider = {
      name: 'email_primary',
      channel: 'email',
      send: () => Promise.resolve({
        kind: 'accepted',
        providerMessageId: ' ',
      }),
    };

    const {
      queue,
      snapshotOf,
      dependencies,
      failures,
    } = setup({ email });

    const deliveries = [
      queue(EMAIL),
      queue(),
    ];

    const [
      unparsable,
      other,
    ] = deliveries as [ClaimedDelivery, ClaimedDelivery];

    expect(await deliverMessages(
      dependencies,
      deliveries,
    )).toEqual([
      {
        kind: 'retry_later',
        at: new Date(ACCEPTED_AT.getTime() + FAILURE_RETRY_DELAY_MS),
      },
      { kind: 'ack' },
    ]);

    expect(failures.map((failure) => failure.messageId)).toEqual([unparsable.messageId]);
    expect(snapshotOf(unparsable)?.status).toBe('sending');
    expect(snapshotOf(other)?.status).toBe('sent');
  });

  it('releases, untouched, the deliveries of a batch beyond its provider\'s bulkhead, and gives every slot back', async () => {
    const {
      primary,
      bulkheads,
      queue,
      snapshotOf,
      dependencies,
    } = setup({ primaryLimit: 1 });

    const deliveries = [
      queue(),
      queue(),
      queue(EMAIL),
      queue(),
    ];

    const [
      first,
      second,
      ,
      fourth,
    ] = deliveries as [ClaimedDelivery, ClaimedDelivery, ClaimedDelivery, ClaimedDelivery];

    const release = {
      kind: 'release',
      at: new Date(ACCEPTED_AT.getTime() + BULKHEAD_RETRY_DELAY_MS),
    };

    expect(await deliverMessages(
      dependencies,
      deliveries,
    )).toEqual([
      { kind: 'ack' },
      release,
      { kind: 'ack' },
      release,
    ]);

    expect(primary.calls.map((call) => call.messageId)).toEqual([first.messageId]);

    for (const delivery of [
      second,
      fourth,
    ]) {
      expect(snapshotOf(delivery)).toMatchObject({
        status: 'queued',
        attempts: 0,
      });
    }

    expect(bulkheads.inFlight('sms_primary')).toBe(0);
  });

  it('retries the whole batch at the earliest cooldown end when every breaker is open, reading them once per channel', async () => {
    const {
      unitOfWork,
      primary,
      backup,
      breakers,
      clock,
      queue,
      snapshotOf,
      dependencies,
    } = setup();

    for (const provider of [
      'sms_primary',
      'sms_backup',
    ]) {
      for (let failure = 0; failure < 2; failure += 1) {
        await breakers.record(
          provider,
          'failure',
          clock.now(),
        );
      }
    }

    const read = vi.spyOn(
      breakers,
      'read',
    );

    const deliveries = [
      queue(),
      queue(),
      queue(),
    ];

    const commitsBefore = unitOfWork.commits;

    expect(await deliverMessages(
      dependencies,
      deliveries,
    )).toEqual(deliveries.map(() => ({
      kind: 'retry_later',
      at: new Date(ACCEPTED_AT.getTime() + 30_000),
    })));

    expect(read).toHaveBeenCalledTimes(1);
    expect(primary.calls).toEqual([]);
    expect(backup.calls).toEqual([]);
    expect(unitOfWork.commits - commitsBefore).toBe(1);

    for (const delivery of deliveries) {
      expect(snapshotOf(delivery)).toMatchObject({
        status: 'queued',
        attempts: 0,
      });
    }
  });

  it('fails an expired message of the batch without a call, and sends the others', async () => {
    const {
      primary,
      store,
      queue,
      snapshotOf,
      typesOf,
      dependencies,
    } = setup({ messageTtlSeconds: 60 });

    const expired = store(newMessage(
      'acct-1',
      { acceptedAt: new Date(ACCEPTED_AT.getTime() - 60_000) },
    ));

    const fresh = queue();

    expect(await deliverMessages(
      dependencies,
      [
        expired,
        fresh,
      ],
    )).toEqual([
      { kind: 'ack' },
      { kind: 'ack' },
    ]);

    expect(primary.calls.map((call) => call.messageId)).toEqual([fresh.messageId]);

    expect(typesOf(expired)).toEqual([
      'accepted',
      'queued',
      'failed',
    ]);

    expect(snapshotOf(fresh)?.status).toBe('sent');
  });

  it('leaves alone a message another consumer took over between the phases, and settles the rest of the batch', async () => {
    const {
      primary,
      queue,
      snapshotOf,
      typesOf,
      dependencies,
    } = setup();

    const deliveries = [
      queue(),
      queue(),
    ];

    const [
      takenOver,
      other,
    ] = deliveries as [ClaimedDelivery, ClaimedDelivery];

    primary.beforeAnswer = async () => {
      primary.beforeAnswer = () => Promise.resolve();

      // The lease ended during the calls, and another consumer delivered the first message.
      expect(await deliverOne(
        dependencies,
        takenOver,
      )).toEqual({ kind: 'ack' });
    };

    expect(await deliverMessages(
      dependencies,
      deliveries,
    )).toEqual([
      { kind: 'ack' },
      { kind: 'ack' },
    ]);

    expect(primary.sends).toEqual([
      `${takenOver.messageId}:1`,
      `${other.messageId}:1`,
    ]);

    expect(typesOf(takenOver)).toEqual([
      'accepted',
      'queued',
      'sending',
      'sent',
    ]);

    expect(snapshotOf(other)?.status).toBe('sent');
  });
});
