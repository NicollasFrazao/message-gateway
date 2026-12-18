import { SESv2ServiceException } from '@aws-sdk/client-sesv2';
import { describe, expect, it, vi } from 'vitest';
import { Bulkheads } from '../../../src/application/bulkheads.js';
import type { DeliveryDependencies } from '../../../src/application/deliver-message.js';
import type {
  ClaimedDelivery,
  Provider,
  Timer,
} from '../../../src/application/ports.js';
import { createRoutePlan } from '../../../src/domain/routing.js';
import { SesEmailProvider } from '../../../src/infrastructure/providers/ses-email-provider.js';
import { SimulatedProvider } from '../../../src/infrastructure/providers/simulated-provider.js';
import { deliverOne, FAILURE_RETRY_DELAY_MS } from '../../support/deliver-one.js';
import { FakeClock, testWebhookFanOut } from '../../support/fakes.js';
import { InMemoryBreakerStore } from '../../support/in-memory-breaker-store.js';
import { InMemoryDeliveryUnitOfWork } from '../../support/in-memory-delivery.js';
import { InMemoryProviderIdempotencyStore } from '../../../src/infrastructure/in-memory-provider-idempotency-store.js';
import { ACCEPTED_AT, newMessage } from '../../support/messages.js';

/** A timer whose every wait is over at once: the simulated backup's latency is 0. */
const IMMEDIATE_TIMER: Timer = { wait: () => Promise.resolve() };

/** The error SES answers when it fails on its side: a 500 `InternalFailure`. */
function internalFailure(): SESv2ServiceException {
  return new SESv2ServiceException({
    name: 'InternalFailure',
    message: 'Internal failure.',
    $fault: 'server',
    $metadata: { httpStatusCode: 500 },
  });
}

/**
 * A queued e-mail, the route `ses_primary,email_backup` of an SES provider whose stubbed client fails
 * with a 5xx and a simulated backup that always accepts, and breakers that open at the first failure.
 */
function setup() {
  const clock = new FakeClock(ACCEPTED_AT);
  const unitOfWork = new InMemoryDeliveryUnitOfWork();
  const client = { send: vi.fn(() => Promise.reject(internalFailure())) };

  const breakers = new InMemoryBreakerStore({
    failureThreshold: 1,
    windowMs: 10_000,
    cooldownMs: 30_000,
  });

  const ses = new SesEmailProvider({
    name: 'ses_primary',
    fromAddress: 'noreply@example.com',
    configurationSet: null,
    client,
    timeoutMs: 10_000,
    store: new InMemoryProviderIdempotencyStore(),
    clock,
    onStoreError: () => undefined,
  });

  const backup = new SimulatedProvider({
    name: 'email_backup',
    channel: 'email',
    latency: {
      kind: 'fixed',
      ms: 0,
    },
    retryableRate: 0,
    permanentRate: 0,
    rateLimitPerSecond: 1000,
    seed: 1,
    instance: 'test',
    clock,
    timer: IMMEDIATE_TIMER,
  });

  const plan = createRoutePlan(
    'email',
    [
      ses.name,
      backup.name,
    ],
  );

  const message = newMessage(
    'acct-1',
    {
      draft: {
        channel: 'email',
        recipient: 'ana@example.com',
        content: {
          subject: 'Hello',
          text: 'Hi Ana',
        },
      },
    },
  );

  unitOfWork.add(message);

  const dependencies: DeliveryDependencies = {
    unitOfWork,
    providers: new Map<string, Provider>([
      [
        ses.name,
        ses,
      ],
      [
        backup.name,
        backup,
      ],
    ]),
    routePlans: new Map([
      [
        'email',
        plan,
      ],
    ]),
    clock,
    breakers,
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
    client,
    clock,
    message,
    deliver: () => deliverOne(
      dependencies,
      delivery,
    ),
    stored: () => unitOfWork.find(message.id),
    breakerOf: async (provider: string) => (await breakers.read(plan)).get(provider)?.stateAt(clock.now()),
  };
}

describe('SesEmailProvider in delivery', () => {
  it('fails over from SES answering a 5xx to the simulated email_backup, opening the SES breaker', async () => {
    const {
      client,
      clock,
      message,
      deliver,
      stored,
      breakerOf,
    } = setup();

    expect(await deliver()).toEqual({
      kind: 'retry_later',
      at: new Date(ACCEPTED_AT.getTime() + 500),
    });

    expect(client.send).toHaveBeenCalledOnce();

    expect(stored()?.events[3]).toMatchObject({
      type: 'queued',
      attempt: 1,
      provider: 'ses_primary',
      reason: 'transient_error',
    });

    expect(await breakerOf('ses_primary')).toBe('open');

    clock.advance(500);

    expect(await deliver()).toEqual({ kind: 'ack' });

    // The open breaker keeps the retry off SES: the backup takes attempt 2.
    expect(client.send).toHaveBeenCalledOnce();

    expect(stored()?.events.map((event) => event.type)).toEqual([
      'accepted',
      'queued',
      'sending',
      'queued',
      'sending',
      'sent',
    ]);

    expect(stored()?.snapshot).toMatchObject({
      id: message.id,
      status: 'sent',
      attempts: 2,
      lastProvider: 'email_backup',
      providerMessageId: 'email_backup_test_1',
    });
  });
});
