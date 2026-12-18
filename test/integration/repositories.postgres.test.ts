import { randomUUID } from 'node:crypto';
import { afterAll, describe, it } from 'vitest';
import { PostgresAccountRepository } from '../../src/infrastructure/postgres-account-repository.js';
import type { OutboxEntry } from '../../src/application/ports.js';
import type { MessageEvent } from '../../src/domain/message.js';
import { PostgresDeliveryUnitOfWork } from '../../src/infrastructure/postgres-delivery-unit-of-work.js';
import { PostgresApiKeyRepository } from '../../src/infrastructure/postgres-api-key-repository.js';
import { PostgresIdempotencyStore } from '../../src/infrastructure/postgres-idempotency-store.js';
import { PostgresMessageBatchRepository } from '../../src/infrastructure/postgres-message-batch-repository.js';
import { PostgresMessageRepository } from '../../src/infrastructure/postgres-message-repository.js';
import { PostgresOptOutRepository } from '../../src/infrastructure/postgres-opt-out-repository.js';
import { PostgresOutbox } from '../../src/infrastructure/postgres-outbox.js';
import { PostgresQueueStats } from '../../src/infrastructure/postgres-queue-stats.js';
import { PostgresSubmissionUnitOfWork } from '../../src/infrastructure/postgres-submission-unit-of-work.js';
import { PostgresWebhookDeliveryRepository } from '../../src/infrastructure/postgres-webhook-delivery-repository.js';
import { PostgresWebhookRepository } from '../../src/infrastructure/postgres-webhook-repository.js';
import { accountRepositoryContract } from '../contract/account-repository.contract.js';
import { apiKeyRepositoryContract } from '../contract/api-key-repository.contract.js';
import { idempotencyStoreContract } from '../contract/idempotency-store.contract.js';
import { messageBatchRepositoryContract } from '../contract/message-batch-repository.contract.js';
import { messageRepositoryContract } from '../contract/message-repository.contract.js';
import { optOutRepositoryContract } from '../contract/opt-out-repository.contract.js';
import { deliveryUnitOfWorkContract } from '../contract/delivery-unit-of-work.contract.js';
import { outboxContract } from '../contract/outbox.contract.js';
import { queueStatsContract } from '../contract/queue-stats.contract.js';
import { submissionUnitOfWorkContract } from '../contract/submission-unit-of-work.contract.js';
import { webhookDeliveryRepositoryContract } from '../contract/webhook-delivery-repository.contract.js';
import { webhookRepositoryContract } from '../contract/webhook-repository.contract.js';
import { FakeClock } from '../support/fakes.js';
import { newMessage } from '../support/messages.js';
import { committedDeliveries, recording, testPool, writesDeliveries } from './helpers.js';

const pool = testPool();

afterAll(async () => {
  await pool.end();
});

/** A row in `accounts` for keys and opt-outs to belong to, inserted with raw SQL so the test depends on no adapter. */
async function existingAccount(): Promise<string> {
  const id = `acct-${randomUUID()}`;

  await pool.query(
    "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Keys', 1, 1)",
    [id],
  );

  return id;
}

/** The outbox entries of a message, read with raw SQL, as the port has no reader. */
async function entriesOf(messageId: string): Promise<OutboxEntry[]> {
  const { rows } = await pool.query<{
    message_id: string;
    message_created_at: Date;
    partition_key: string;
    available_at: Date;
  }>(
    'SELECT message_id, message_created_at, partition_key, available_at FROM outbox WHERE message_id = $1',
    [messageId],
  );

  return rows.map((row) => ({
    messageId: row.message_id,
    messageCreatedAt: row.message_created_at,
    partitionKey: row.partition_key,
    availableAt: row.available_at,
  }));
}

describe('AccountRepository in PostgreSQL', () => {
  it.each(accountRepositoryContract)('$name', async ({ check }) => {
    await check(new PostgresAccountRepository(pool));
  });
});

describe('ApiKeyRepository in PostgreSQL', () => {
  it.each(apiKeyRepositoryContract)('$name', async ({ check }) => {
    await check({
      keys: new PostgresApiKeyRepository(pool),
      existingAccount: async (rateLimit) => {
        const id = `acct-${randomUUID()}`;

        await pool.query(
          "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Keys', $2, $3)",
          [
            id,
            rateLimit.perSecond,
            rateLimit.burst,
          ],
        );

        return id;
      },
    });
  });
});

describe('OptOutRepository in PostgreSQL', () => {
  it.each(optOutRepositoryContract)('$name', async ({ check }) => {
    await check({
      optOuts: new PostgresOptOutRepository(pool),
      existingAccount,
    });
  });
});

describe('WebhookRepository in PostgreSQL', () => {
  it.each(webhookRepositoryContract)('$name', async ({ check }) => {
    await check({
      webhooks: new PostgresWebhookRepository(pool),
      existingAccount,
    });
  });
});

describe('WebhookDeliveryRepository in PostgreSQL', () => {
  it.each(webhookDeliveryRepositoryContract)('$name', async ({ check }) => {
    await check({
      repository: new PostgresWebhookDeliveryRepository(pool),
      webhooks: new PostgresWebhookRepository(pool),
      existingAccount,
      addDelivery: async (delivery) => {
        await pool.query(
          `INSERT INTO webhook_deliveries (id, account_id, webhook_id, event_id, event_type, message_id,
                                           message_created_at, payload, attempts, available_at, status,
                                           last_status_code, reason, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $7, $14)`,
          [
            delivery.id,
            delivery.accountId,
            delivery.webhookId,
            delivery.eventId,
            delivery.eventType,
            delivery.messageId,
            delivery.createdAt,
            delivery.payload,
            delivery.attempts,
            delivery.availableAt,
            delivery.status,
            delivery.lastStatusCode,
            delivery.reason,
            delivery.updatedAt,
          ],
        );
      },
      addAttempt: async (
        deliveryId,
        attempt,
      ) => {
        await pool.query(
          `INSERT INTO webhook_delivery_attempts (delivery_id, attempt, at, status_code, reason, duration_ms)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            deliveryId,
            attempt.attempt,
            attempt.at,
            attempt.statusCode,
            attempt.reason,
            attempt.durationMs,
          ],
        );
      },
      renewalOf: async (deliveryId) => {
        const { rows: [row] } = await pool.query<{
          attempt_limit: number | null;
          deadline_at: Date | null;
        }>(
          'SELECT attempt_limit, deadline_at FROM webhook_deliveries WHERE id = $1',
          [deliveryId],
        );

        return {
          attemptLimit: row?.attempt_limit ?? null,
          deadlineAt: row?.deadline_at ?? null,
        };
      },
    });
  });
});

describe('MessageRepository in PostgreSQL', () => {
  it.each(messageRepositoryContract)('$name', async ({ check }) => {
    await check({
      messages: new PostgresMessageRepository(pool),
      existingAccount,
    });
  });
});

describe('MessageBatchRepository in PostgreSQL', () => {
  it.each(messageBatchRepositoryContract)('$name', async ({ check }) => {
    await check({
      batches: new PostgresMessageBatchRepository(pool),
      existingAccount,
    });
  });
});

describe('IdempotencyStore in PostgreSQL', () => {
  it.each(idempotencyStoreContract)('$name', async ({ check }) => {
    await check({
      store: new PostgresIdempotencyStore(pool),
      existingAccount,
    });
  });
});

describe('Outbox in PostgreSQL', () => {
  it.each(outboxContract)('$name', async ({ check }) => {
    await check({
      outbox: new PostgresOutbox(pool),
      messages: new PostgresMessageRepository(pool),
      existingAccount,
      entriesOf,
    });
  });
});

describe('SubmissionUnitOfWork in PostgreSQL', () => {
  it.each(submissionUnitOfWorkContract)('$name', async ({ check }) => {
    let deliveryStatements = 0;

    const recorded = recording(
      pool,
      (statement) => {
        deliveryStatements += writesDeliveries(statement) ? 1 : 0;
      },
    );

    await check({
      unitOfWork: new PostgresSubmissionUnitOfWork(recorded),
      existingAccount,
      messages: new PostgresMessageRepository(pool),
      idempotency: new PostgresIdempotencyStore(pool),
      optOuts: new PostgresOptOutRepository(pool),
      entriesOf,
      webhooks: new PostgresWebhookRepository(pool),
      deliveries: async (messageId) => committedDeliveries(
        pool,
        messageId,
      ),
      deliveryStatements: () => deliveryStatements,
    });
  });
});

describe('QueueStats in PostgreSQL', () => {
  // Each case runs in a transaction it rolls back, over an outbox it empties inside it: the rows
  // other files left stay, and `now()` stands still, so the ages are exact.
  it.each(queueStatsContract)('$name', async ({ check }) => {
    const client = await pool.connect();
    const clock = new FakeClock();

    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM outbox');

      const accountId = `acct-${randomUUID()}`;
      const messages = new PostgresMessageRepository(client);

      await client.query(
        "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Queue', 1, 1)",
        [accountId],
      );

      await check({
        stats: new PostgresQueueStats(
          client,
          clock,
        ),
        addEntry: async (secondsAgo) => {
          const message = newMessage(accountId);

          await messages.insert(message);

          await client.query(
            `INSERT INTO outbox (message_id, message_created_at, partition_key, available_at)
             VALUES ($1, $2, $3, now() - make_interval(secs => $4))`,
            [
              message.id,
              message.acceptedAt,
              accountId,
              secondsAgo,
            ],
          );
        },
        advanceCache: (milliseconds) => {
          clock.advance(milliseconds);
        },
      });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('DeliveryUnitOfWork in PostgreSQL', () => {
  it.each(deliveryUnitOfWorkContract)('$name', async ({ check }) => {
    const messages = new PostgresMessageRepository(pool);

    let deliveryStatements = 0;

    const recorded = recording(
      pool,
      (statement) => {
        deliveryStatements += writesDeliveries(statement) ? 1 : 0;
      },
    );

    await check({
      unitOfWork: new PostgresDeliveryUnitOfWork(recorded),
      accountId: await existingAccount(),
      existingAccount,
      webhooks: new PostgresWebhookRepository(pool),
      deliveries: async (messageId) => committedDeliveries(
        pool,
        messageId,
      ),
      deliveryStatements: () => deliveryStatements,
      add: (message) => messages.insert(message),
      events: async (key) => {
        const { rows } = await pool.query<MessageEvent>(
          `SELECT type, at, attempt, provider, reason
             FROM message_events
            WHERE message_id = $1 AND message_created_at = $2
            ORDER BY seq`,
          [
            key.messageId,
            key.messageCreatedAt,
          ],
        );

        return rows;
      },
    });
  });
});
