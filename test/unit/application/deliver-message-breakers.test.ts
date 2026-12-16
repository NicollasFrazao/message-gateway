import { describe, expect, it, vi } from 'vitest';
import { Bulkheads } from '../../../src/application/bulkheads.js';
import type { DeliveryDependencies } from '../../../src/application/deliver-message.js';
import { deliverOne, FAILURE_RETRY_DELAY_MS } from '../../support/deliver-one.js';
import { BreakerStoreUnavailableError } from '../../../src/application/errors.js';
import type { BreakerStore, DeliveryVerdict, ProviderResponse } from '../../../src/application/ports.js';
import type { CircuitBreakerSettings } from '../../../src/domain/circuit-breaker.js';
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

const SETTINGS: CircuitBreakerSettings = {
  failureThreshold: 2,
  windowMs: 10_000,
  cooldownMs: 30_000,
};

const PLAN = createRoutePlan(
  'sms',
  [
    'sms_primary',
    'sms_backup',
  ],
);

/** What the workers of one test share: the messages, the time and the breakers. */
interface Shared {
  readonly unitOfWork: InMemoryDeliveryUnitOfWork;
  readonly clock: FakeClock;
  readonly breakers: BreakerStore;
}

/** A worker of its own: its providers, its dependencies, and how to deliver a new message with them. */
interface Worker {
  readonly primary: ScriptedProvider;
  readonly backup: ScriptedProvider;
  readonly dependencies: DeliveryDependencies;
  /** Every error the worker heard the breaker store fail with. */
  readonly unavailable: BreakerStoreUnavailableError[];
  /** Queues a new message, delivers it once, and gives the verdict and the message's stored record. */
  deliverNew: () => Promise<{
    verdict: DeliveryVerdict;
    messageId: string;
  }>;
}

function sharedState(breakers?: BreakerStore): Shared {
  return {
    unitOfWork: new InMemoryDeliveryUnitOfWork(),
    clock: new FakeClock(ACCEPTED_AT),
    breakers: breakers ?? new InMemoryBreakerStore(SETTINGS),
  };
}

/** Builds a worker over `shared`, with its own providers answering from their scripts. */
function worker(
  shared: Shared,
  scripts: {
    primary?: readonly ProviderResponse[];
    backup?: readonly ProviderResponse[];
  } = {},
): Worker {
  const primary = new ScriptedProvider(
    'sms_primary',
    'sms',
    scripts.primary,
  );

  const backup = new ScriptedProvider(
    'sms_backup',
    'sms',
    scripts.backup,
  );

  const unavailable: BreakerStoreUnavailableError[] = [];

  const dependencies: DeliveryDependencies = {
    unitOfWork: shared.unitOfWork,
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
        PLAN,
      ],
    ]),
    clock: shared.clock,
    breakers: shared.breakers,
    onBreakersUnavailable: (error) => {
      unavailable.push(error);
    },
    bulkheads: new Bulkheads(new Map()),
    bulkheadRetryDelayMs: 200,
    retryPolicy: {
      baseDelayMs: 1000,
      maxDelayMs: 60_000,
      maxAttempts: 5,
    },
    messageTtlSeconds: 86_400,
    random: () => 0,
    failureRetryDelayMs: FAILURE_RETRY_DELAY_MS,
    ...testWebhookFanOut(),
    onDeliveryFailed: () => undefined,
  };

  return {
    primary,
    backup,
    dependencies,
    unavailable,
    deliverNew: async () => {
      const message = newMessage(
        'acct-1',
        { acceptedAt: shared.clock.now() },
      );

      shared.unitOfWork.add(message);

      const verdict = await deliverOne(
        dependencies,
        {
          messageId: message.id,
          messageCreatedAt: message.acceptedAt,
          partitionKey: 'acct-1',
          attempts: 0,
          leaseExpiresAt: new Date(shared.clock.now().getTime() + 30_000),
        },
      );

      return {
        verdict,
        messageId: message.id,
      };
    },
  };
}

/** Reads the state of `provider`'s breaker now. */
async function stateOf(
  shared: Shared,
  provider: string,
): Promise<string | undefined> {
  return (await shared.breakers.read(PLAN)).get(provider)?.stateAt(shared.clock.now());
}

/** A store that fails every call with `error`. */
function failingStore(error: Error): BreakerStore {
  return {
    read: () => Promise.reject(error),
    record: () => Promise.reject(error),
  };
}

describe('deliverMessages, one delivery at a time with circuit breakers', () => {
  it('fails over to the next provider once the first one\'s breaker opens, in every worker', async () => {
    const shared = sharedState();

    const first = worker(
      shared,
      {
        primary: [
          TRANSIENT,
          TRANSIENT,
        ],
      },
    );

    // Two new messages, each tried on the primary first: its breaker opens.
    expect((await first.deliverNew()).verdict.kind).toBe('retry_later');
    expect((await first.deliverNew()).verdict.kind).toBe('retry_later');

    expect(await stateOf(
      shared,
      'sms_primary',
    )).toBe('open');

    // A new message no longer starts on the primary.
    const next = await first.deliverNew();

    expect(next.verdict).toEqual({ kind: 'ack' });
    expect(first.primary.calls).toHaveLength(2);
    expect(first.backup.calls.map((call) => call.messageId)).toEqual([next.messageId]);

    // A worker that never saw the primary fail routes to the backup too.
    const second = worker(shared);

    expect((await second.deliverNew()).verdict).toEqual({ kind: 'ack' });
    expect(second.primary.calls).toEqual([]);
    expect(second.backup.calls).toHaveLength(1);
  });

  it('closes the breaker when the half-open probe succeeds', async () => {
    const shared = sharedState();

    await shared.breakers.record(
      'sms_primary',
      'failure',
      shared.clock.now(),
    );

    await shared.breakers.record(
      'sms_primary',
      'failure',
      shared.clock.now(),
    );

    shared.clock.advance(30_000);

    expect(await stateOf(
      shared,
      'sms_primary',
    )).toBe('half_open');

    const probing = worker(shared);

    expect((await probing.deliverNew()).verdict).toEqual({ kind: 'ack' });
    expect(probing.primary.calls).toHaveLength(1);

    expect(await stateOf(
      shared,
      'sms_primary',
    )).toBe('closed');
  });

  it('reopens the breaker when the half-open probe fails, and routes past it again', async () => {
    const shared = sharedState();

    await shared.breakers.record(
      'sms_primary',
      'failure',
      shared.clock.now(),
    );

    await shared.breakers.record(
      'sms_primary',
      'failure',
      shared.clock.now(),
    );

    shared.clock.advance(30_000);

    const probing = worker(
      shared,
      { primary: [TRANSIENT] },
    );

    expect((await probing.deliverNew()).verdict.kind).toBe('retry_later');

    expect(await stateOf(
      shared,
      'sms_primary',
    )).toBe('open');

    expect((await probing.deliverNew()).verdict).toEqual({ kind: 'ack' });
    expect(probing.primary.calls).toHaveLength(1);
    expect(probing.backup.calls).toHaveLength(1);
  });

  it('retries at the earliest cooldown end, without an attempt, when every breaker is open', async () => {
    const shared = sharedState();

    for (const provider of PLAN.providers) {
      await shared.breakers.record(
        provider,
        'failure',
        shared.clock.now(),
      );

      await shared.breakers.record(
        provider,
        'failure',
        shared.clock.now(),
      );

      shared.clock.advance(5000);
    }

    const idle = worker(shared);

    const {
      verdict,
      messageId,
    } = await idle.deliverNew();

    // The primary opened first, at the start: its cooldown ends 30 s later.
    expect(verdict).toEqual({
      kind: 'retry_later',
      at: new Date(ACCEPTED_AT.getTime() + 30_000),
    });

    expect(idle.primary.calls).toEqual([]);
    expect(idle.backup.calls).toEqual([]);

    expect(shared.unitOfWork.find(messageId)?.snapshot).toMatchObject({
      status: 'queued',
      attempts: 0,
    });
  });

  it('records a permanent error as a success, and nothing for a rate-limited call', async () => {
    const shared = sharedState();

    const record = vi.spyOn(
      shared.breakers,
      'record',
    );

    const sending = worker(
      shared,
      {
        primary: [
          {
            kind: 'rate_limited',
            retryAt: ACCEPTED_AT,
          },
          {
            kind: 'permanent_error',
            reason: 'invalid_number',
          },
        ],
      },
    );

    expect((await sending.deliverNew()).verdict.kind).toBe('retry_later');
    expect(record).not.toHaveBeenCalled();

    expect((await sending.deliverNew()).verdict).toEqual({ kind: 'ack' });

    expect(record.mock.calls.map(([
      provider,
      outcome,
    ]) => [
      provider,
      outcome,
    ])).toEqual([
      [
        'sms_primary',
        'success',
      ],
    ]);
  });

  it('records a provider that throws as a failure, and lets the error through', async () => {
    const shared = sharedState();
    const throwing = worker(shared);

    throwing.primary.beforeAnswer = () => Promise.reject(new Error('the provider cannot be reached'));

    await expect(throwing.deliverNew()).rejects.toThrow('the provider cannot be reached');

    await expect(throwing.deliverNew()).rejects.toThrow('the provider cannot be reached');

    expect(await stateOf(
      shared,
      'sms_primary',
    )).toBe('open');
  });

  it('treats every breaker as closed while the store is unavailable, and reports it', async () => {
    const unavailable = new BreakerStoreUnavailableError(new Error('connection refused'));
    const shared = sharedState(failingStore(unavailable));
    const sending = worker(shared);

    expect((await sending.deliverNew()).verdict).toEqual({ kind: 'ack' });
    expect(sending.primary.calls).toHaveLength(1);

    expect(sending.unavailable).toEqual([
      unavailable,
      unavailable,
    ]);
  });

  it('lets any other error of the store through', async () => {
    const reading = worker(sharedState(failingStore(new Error('a bug in the store'))));

    await expect(reading.deliverNew()).rejects.toThrow('a bug in the store');
    expect(reading.primary.calls).toEqual([]);

    const recordingStore = new InMemoryBreakerStore(SETTINGS);

    vi.spyOn(
      recordingStore,
      'record',
    ).mockRejectedValue(new Error('a bug in the store'));

    const recording = worker(sharedState(recordingStore));

    await expect(recording.deliverNew()).rejects.toThrow('a bug in the store');
    expect(recording.primary.calls).toHaveLength(1);
  });
});
