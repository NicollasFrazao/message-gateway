import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { Bulkheads } from '../../src/application/bulkheads.js';
import type { DeliveryDependencies } from '../../src/application/deliver-message.js';
import { deliverOne, FAILURE_RETRY_DELAY_MS } from '../support/deliver-one.js';
import { BreakerStoreUnavailableError } from '../../src/application/errors.js';
import type { ProviderResponse } from '../../src/application/ports.js';
import type { CircuitBreakerSettings } from '../../src/domain/circuit-breaker.js';
import { createRoutePlan } from '../../src/domain/routing.js';
import { createRedis } from '../../src/infrastructure/redis.js';
import { RedisBreakerStore } from '../../src/infrastructure/redis-breaker-store.js';
import { breakerStoreContract } from '../contract/breaker-store.contract.js';
import { FakeClock, testWebhookFanOut } from '../support/fakes.js';
import { InMemoryDeliveryUnitOfWork } from '../support/in-memory-delivery.js';
import { ACCEPTED_AT, newMessage } from '../support/messages.js';
import { ScriptedProvider } from '../support/scripted-provider.js';
import { testRedis } from './helpers.js';

const redis = testRedis();
const otherRedis = testRedis();

const SETTINGS: CircuitBreakerSettings = {
  failureThreshold: 2,
  windowMs: 10_000,
  cooldownMs: 30_000,
};

const TRANSIENT: ProviderResponse = {
  kind: 'transient_error',
  reason: 'simulated_transient_failure',
};

afterAll(async () => {
  await redis.quit();
  await otherRedis.quit();
});

/** A plan of two providers no other test or run uses, since the Redis database is shared by the run. */
function freshPlan() {
  return createRoutePlan(
    'sms',
    [
      `primary_${randomUUID()}`,
      `backup_${randomUUID()}`,
    ],
  );
}

describe('BreakerStore in Redis', () => {
  it.each(breakerStoreContract)('$name', async ({ check }) => {
    await check({
      createStore: (settings) => new RedisBreakerStore(
        redis,
        settings,
      ),
    });
  });
});

describe('RedisBreakerStore', () => {
  it('fails over in a worker on another Redis client that never saw the failures', async () => {
    const plan = freshPlan();

    const [
      primaryName,
      backupName,
    ] = plan.providers as [string, string];

    const unitOfWork = new InMemoryDeliveryUnitOfWork();
    const clock = new FakeClock(ACCEPTED_AT);

    /** A worker with its own providers and its own Redis client. */
    const workerOn = (
      client: typeof redis,
      primaryScript: readonly ProviderResponse[] = [],
    ) => {
      const primary = new ScriptedProvider(
        primaryName,
        'sms',
        primaryScript,
      );

      const backup = new ScriptedProvider(
        backupName,
        'sms',
      );

      const dependencies: DeliveryDependencies = {
        unitOfWork,
        providers: new Map([
          [
            primaryName,
            primary,
          ],
          [
            backupName,
            backup,
          ],
        ]),
        routePlans: new Map([
          [
            'sms',
            plan,
          ],
        ]),
        clock,
        breakers: new RedisBreakerStore(
          client,
          SETTINGS,
        ),
        onBreakersUnavailable: (error) => {
          throw error;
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
        onDeliveryFailed: () => undefined,
        ...testWebhookFanOut(),
      };

      return {
        primary,
        backup,
        deliverNew: async () => {
          const message = newMessage('acct-1');

          unitOfWork.add(message);

          return deliverOne(
            dependencies,
            {
              messageId: message.id,
              messageCreatedAt: message.acceptedAt,
              partitionKey: 'acct-1',
              attempts: 0,
              leaseExpiresAt: new Date(ACCEPTED_AT.getTime() + 30_000),
            },
          );
        },
      };
    };

    const first = workerOn(
      redis,
      [
        TRANSIENT,
        TRANSIENT,
      ],
    );

    expect((await first.deliverNew()).kind).toBe('retry_later');
    expect((await first.deliverNew()).kind).toBe('retry_later');
    expect(await first.deliverNew()).toEqual({ kind: 'ack' });
    expect(first.primary.calls).toHaveLength(2);
    expect(first.backup.calls).toHaveLength(1);

    const second = workerOn(otherRedis);

    expect(await second.deliverNew()).toEqual({ kind: 'ack' });
    expect(second.primary.calls).toEqual([]);
    expect(second.backup.calls).toHaveLength(1);
  });

  it('stores the domain memory under a prefixed key that does not expire', async () => {
    const plan = freshPlan();

    const store = new RedisBreakerStore(
      redis,
      SETTINGS,
    );

    const provider = plan.providers[0] ?? '';

    await store.record(
      provider,
      'failure',
      ACCEPTED_AT,
    );

    expect(JSON.parse(await redis.get(`circuit_breaker:${provider}`) ?? 'null')).toEqual({
      kind: 'closed',
      failuresAt: [ACCEPTED_AT.getTime()],
    });

    await store.record(
      provider,
      'failure',
      ACCEPTED_AT,
    );

    expect(JSON.parse(await redis.get(`circuit_breaker:${provider}`) ?? 'null')).toEqual({
      kind: 'open',
      openedAt: ACCEPTED_AT.getTime(),
    });

    expect(await redis.pttl(`circuit_breaker:${provider}`)).toBe(-1);
  });

  it('keeps every outcome recorded at once by two clients', async () => {
    const provider = `provider_${randomUUID()}`;

    const settings = {
      ...SETTINGS,
      failureThreshold: 100,
    };

    const stores = [
      new RedisBreakerStore(
        redis,
        settings,
      ),
      new RedisBreakerStore(
        otherRedis,
        settings,
      ),
    ];

    await Promise.all([...Array.from({ length: 40 }).keys()].map(async (index) => stores[index % 2]?.record(
      provider,
      'failure',
      new Date(ACCEPTED_AT.getTime() + index),
    )));

    const stored = JSON.parse(await redis.get(`circuit_breaker:${provider}`) ?? 'null') as { failuresAt: number[] };

    expect(stored.failuresAt).toHaveLength(40);
  });

  it('loads the script again with EVAL after SCRIPT FLUSH', async () => {
    const plan = freshPlan();
    const provider = plan.providers[0] ?? '';

    const store = new RedisBreakerStore(
      redis,
      SETTINGS,
    );

    const evalSpy = vi.spyOn(
      redis,
      'eval',
    );

    try {
      await store.record(
        provider,
        'failure',
        ACCEPTED_AT,
      );

      await redis.script('FLUSH');
      evalSpy.mockClear();

      await store.record(
        provider,
        'failure',
        ACCEPTED_AT,
      );

      expect(evalSpy).toHaveBeenCalledTimes(1);
      expect((await store.read(plan)).get(provider)?.stateAt(ACCEPTED_AT)).toBe('open');
    } finally {
      evalSpy.mockRestore();
    }
  });

  it('rejects with BreakerStoreUnavailableError when Redis cannot be reached', async () => {
    const unreachable = createRedis({
      path: `/nonexistent/${randomUUID()}.sock`,
      db: 0,
    });

    try {
      const store = new RedisBreakerStore(
        unreachable,
        SETTINGS,
      );

      await expect(store.read(freshPlan())).rejects.toBeInstanceOf(BreakerStoreUnavailableError);

      await expect(store.record(
        'provider_unreachable',
        'failure',
        ACCEPTED_AT,
      )).rejects.toBeInstanceOf(BreakerStoreUnavailableError);
    } finally {
      unreachable.disconnect();
    }
  });

  it('rejects with BreakerStoreUnavailableError when a stored breaker does not parse', async () => {
    const plan = freshPlan();
    const provider = plan.providers[0] ?? '';

    await redis.set(
      `circuit_breaker:${provider}`,
      '{"kind":"ajar"}',
    );

    const store = new RedisBreakerStore(
      redis,
      SETTINGS,
    );

    await expect(store.read(plan)).rejects.toBeInstanceOf(BreakerStoreUnavailableError);
  });
});
