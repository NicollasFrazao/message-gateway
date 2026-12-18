import { randomUUID } from 'node:crypto';
import { describe, it } from 'vitest';
import { Account } from '../../src/domain/account.js';
import { accountRepositoryContract } from '../contract/account-repository.contract.js';
import { apiKeyRepositoryContract } from '../contract/api-key-repository.contract.js';
import { deliveryUnitOfWorkContract } from '../contract/delivery-unit-of-work.contract.js';
import { idempotencyStoreContract } from '../contract/idempotency-store.contract.js';
import { messageBatchRepositoryContract } from '../contract/message-batch-repository.contract.js';
import { messageRepositoryContract } from '../contract/message-repository.contract.js';
import { optOutRepositoryContract } from '../contract/opt-out-repository.contract.js';
import { outboxContract } from '../contract/outbox.contract.js';
import { queueStatsContract } from '../contract/queue-stats.contract.js';
import { rateLimiterContract } from '../contract/rate-limiter.contract.js';
import { submissionUnitOfWorkContract } from '../contract/submission-unit-of-work.contract.js';
import { webhookDeliveryRepositoryContract } from '../contract/webhook-delivery-repository.contract.js';
import { webhookRepositoryContract } from '../contract/webhook-repository.contract.js';
import { FakeClock } from '../support/fakes.js';
import { InMemoryDeliveryUnitOfWork } from '../support/in-memory-delivery.js';
import {
  InMemoryAccountRepository,
  InMemoryApiKeyRepository,
  InMemoryOptOutRepository,
  InMemoryWebhookRepository,
} from '../support/in-memory-repositories.js';
import {
  InMemoryIdempotencyStore,
  InMemoryMessageBatchRepository,
  InMemoryMessageRepository,
  InMemoryOutbox,
  InMemorySubmissionUnitOfWork,
} from '../support/in-memory-submission.js';
import { InMemoryQueueStats } from '../support/in-memory-queue-stats.js';
import { InMemoryRateLimiter } from '../support/in-memory-rate-limiter.js';
import { InMemoryWebhookDeliveries } from '../support/in-memory-webhook-deliveries.js';
import { InMemoryWebhookDeliveryRepository } from '../support/in-memory-webhook-delivery-repository.js';
import type { StoredWebhookDelivery } from '../support/in-memory-webhook-deliveries.js';
import type { CommittedWebhookDelivery } from '../contract/webhook-scope.js';

/** A new account id; in memory, nothing needs to exist for a row to belong to it. */
const existingAccount = (): Promise<string> => Promise.resolve(`acct-${randomUUID()}`);

/** The committed deliveries of a message in the store, in id order, as the contracts read them back. */
function committedDeliveries(
  store: InMemoryWebhookDeliveries,
  messageId: string,
): Promise<CommittedWebhookDelivery[]> {
  return Promise.resolve(store.rows
    .filter((row) => row.messageId === messageId)
    .map((row) => ({
      id: row.id,
      webhookId: row.webhookId,
      eventId: row.eventId,
      status: row.status,
      attempts: row.attempts,
      payload: row.payload,
    }))
    .toSorted((
      left,
      right,
    ) => (left.id < right.id ? -1 : 1)));
}

describe('AccountRepository in memory', () => {
  it.each(accountRepositoryContract)('$name', async ({ check }) => {
    await check(new InMemoryAccountRepository());
  });
});

describe('ApiKeyRepository in memory', () => {
  it.each(apiKeyRepositoryContract)('$name', async ({ check }) => {
    const accounts = new InMemoryAccountRepository();

    await check({
      keys: new InMemoryApiKeyRepository(accounts),
      existingAccount: async (rateLimit) => {
        const account = Account.create({
          id: `acct-${randomUUID()}`,
          name: 'Keys',
          rateLimit,
        });

        await accounts.create(account);

        return account.id;
      },
    });
  });
});

describe('OptOutRepository in memory', () => {
  it.each(optOutRepositoryContract)('$name', async ({ check }) => {
    await check({
      optOuts: new InMemoryOptOutRepository(),
      existingAccount,
    });
  });
});

describe('WebhookRepository in memory', () => {
  it.each(webhookRepositoryContract)('$name', async ({ check }) => {
    await check({
      webhooks: new InMemoryWebhookRepository(),
      existingAccount,
    });
  });
});

describe('WebhookDeliveryRepository in memory', () => {
  it.each(webhookDeliveryRepositoryContract)('$name', async ({ check }) => {
    const webhooks = new InMemoryWebhookRepository();
    const deliveries = new InMemoryWebhookDeliveries();

    const rowOf = (deliveryId: string): StoredWebhookDelivery => {
      const row = deliveries.rows.find((candidate) => candidate.id === deliveryId);

      if (row === undefined) {
        throw new Error(`no webhook delivery ${deliveryId}`);
      }

      return row;
    };

    await check({
      repository: new InMemoryWebhookDeliveryRepository(
        deliveries,
        webhooks,
      ),
      webhooks,
      existingAccount,
      addDelivery: (delivery) => {
        deliveries.rows.push({
          ...delivery,
          messageCreatedAt: delivery.createdAt,
          attemptLimit: null,
          deadlineAt: null,
        });

        return Promise.resolve();
      },
      addAttempt: (
        deliveryId,
        attempt,
      ) => {
        deliveries.attempts.push({
          ...attempt,
          deliveryId,
        });

        return Promise.resolve();
      },
      renewalOf: (deliveryId) => {
        const row = rowOf(deliveryId);

        return Promise.resolve({
          attemptLimit: row.attemptLimit,
          deadlineAt: row.deadlineAt,
        });
      },
    });
  });
});

describe('MessageRepository in memory', () => {
  it.each(messageRepositoryContract)('$name', async ({ check }) => {
    await check({
      messages: new InMemoryMessageRepository(),
      existingAccount,
    });
  });
});

describe('MessageBatchRepository in memory', () => {
  it.each(messageBatchRepositoryContract)('$name', async ({ check }) => {
    await check({
      batches: new InMemoryMessageBatchRepository(),
      existingAccount,
    });
  });
});

describe('IdempotencyStore in memory', () => {
  it.each(idempotencyStoreContract)('$name', async ({ check }) => {
    await check({
      store: new InMemoryIdempotencyStore(),
      existingAccount,
    });
  });
});

describe('Outbox in memory', () => {
  it.each(outboxContract)('$name', async ({ check }) => {
    const outbox = new InMemoryOutbox();

    await check({
      outbox,
      messages: new InMemoryMessageRepository(),
      existingAccount,
      entriesOf: (messageId) => Promise.resolve(outbox.entries.filter((entry) => entry.messageId === messageId)),
    });
  });
});

describe('SubmissionUnitOfWork in memory', () => {
  it.each(submissionUnitOfWorkContract)('$name', async ({ check }) => {
    const unitOfWork = new InMemorySubmissionUnitOfWork();
    const { stores } = unitOfWork;

    await check({
      unitOfWork,
      existingAccount,
      messages: stores.messages,
      idempotency: stores.idempotency,
      optOuts: stores.optOuts,
      entriesOf: (messageId) => Promise.resolve(stores.outbox.entries.filter((entry) => entry.messageId === messageId)),
      webhooks: stores.webhooks,
      deliveries: (messageId) => committedDeliveries(
        stores.webhookDeliveries,
        messageId,
      ),
    });
  });
});

describe('RateLimiter in memory', () => {
  it.each(rateLimiterContract)('$name', async ({ check }) => {
    const clock = new FakeClock();

    await check({
      limiter: new InMemoryRateLimiter(clock),
      advance: (milliseconds) => {
        clock.advance(milliseconds);

        return Promise.resolve();
      },
    });
  });
});

describe('QueueStats in memory', () => {
  it.each(queueStatsContract)('$name', async ({ check }) => {
    const clock = new FakeClock();
    const outbox = new InMemoryOutbox();

    await check({
      stats: new InMemoryQueueStats(
        outbox,
        clock,
      ),
      addEntry: (secondsAgo) => outbox.add({
        messageId: `msg-${randomUUID()}`,
        messageCreatedAt: clock.now(),
        partitionKey: 'acct-queue',
        availableAt: new Date(clock.now().getTime() - secondsAgo * 1000),
      }),
      advanceCache: (milliseconds) => {
        clock.advance(milliseconds);
      },
    });
  });
});

describe('DeliveryUnitOfWork in memory', () => {
  it.each(deliveryUnitOfWorkContract)('$name', async ({ check }) => {
    const unitOfWork = new InMemoryDeliveryUnitOfWork();

    await check({
      unitOfWork,
      accountId: await existingAccount(),
      existingAccount,
      webhooks: unitOfWork.webhooks,
      deliveries: (messageId) => committedDeliveries(
        unitOfWork.webhookDeliveries,
        messageId,
      ),
      add: (message) => {
        unitOfWork.add(message);

        return Promise.resolve();
      },
      events: (key) => Promise.resolve([...unitOfWork.find(key.messageId)?.events ?? []]),
    });
  });
});
