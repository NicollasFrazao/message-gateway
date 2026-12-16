import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { messageBatchUseCases, type BatchItem } from '../../src/application/message-batches.js';
import type { PreparedResponse } from '../../src/application/ports.js';
import type { Webhook } from '../../src/domain/webhook.js';
import { uuidIdGenerator } from '../../src/infrastructure/crypto-key-generator.js';
import { PostgresMessageBatchRepository } from '../../src/infrastructure/postgres-message-batch-repository.js';
import { PostgresSubmissionUnitOfWork } from '../../src/infrastructure/postgres-submission-unit-of-work.js';
import { PostgresLiveWebhookReader, PostgresWebhookDeliveryWriter } from '../../src/infrastructure/postgres-webhook-deliveries.js';
import { PostgresWebhookRepository } from '../../src/infrastructure/postgres-webhook-repository.js';
import { deliveriesTo, storeWebhook } from '../contract/webhook-scope.js';
import { FakeClock, nextTurn, testWebhookFanOut } from '../support/fakes.js';
import { newMessage } from '../support/messages.js';
import { recording, testPool, writesDeliveries } from './helpers.js';

const pool = testPool();
const webhooks = new PostgresWebhookRepository(pool);

const RESPONSE: PreparedResponse = {
  status: 201,
  headers: {},
  body: '{}',
};

const SMS: BatchItem = {
  submission: {
    channel: 'sms',
    recipient: '+55 11 98765-4321',
    content: { text: 'Your code is 1234' },
  },
};

afterAll(async () => {
  await pool.end();
});

/** A new account, inserted with raw SQL so the test depends on no adapter. */
async function existingAccount(): Promise<string> {
  const id = `acct-${randomUUID()}`;

  await pool.query(
    "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Fan-out', 1, 1)",
    [id],
  );

  return id;
}

/** A stored delivery, as `status reason`, for each delivery of the webhook, in id order. */
async function statesOf(webhook: Webhook): Promise<string[]> {
  const { rows } = await pool.query<{ state: string }>(
    `SELECT status || ' ' || coalesce(reason, '-') AS state
       FROM webhook_deliveries
      WHERE webhook_id = $1
      ORDER BY id COLLATE "C"`,
    [webhook.id],
  );

  return rows.map((row) => row.state);
}

/** Deletes the webhook at its first version, and tells whether it was deleted. */
async function deleteWebhook(
  webhook: Webhook,
  expectedVersion = webhook.version,
): Promise<boolean> {
  return webhooks.delete({
    accountId: webhook.accountId,
    id: webhook.id,
    expectedVersion,
    now: new Date(),
  });
}

/** Whether a statement that changes `webhooks` is waiting on a lock. */
async function isDeleteWaiting(): Promise<boolean> {
  const { rows: [row] } = await pool.query<{ waiting: number }>(
    `SELECT count(*)::int AS waiting
       FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND query LIKE '%UPDATE webhooks%'`,
  );

  return (row?.waiting ?? 0) > 0;
}

describe('the fan-out of a submission in PostgreSQL', () => {
  it.each([
    1,
    20,
  ])('submits a batch of %i messages with one read of the webhooks and one INSERT INTO webhook_deliveries', async (count) => {
    const accountId = await existingAccount();

    const webhook = await storeWebhook(
      webhooks,
      accountId,
    );

    let webhookReads = 0;
    let deliveryWrites = 0;

    const recorded = recording(
      pool,
      (statement) => {
        webhookReads += /FROM webhooks\b[\s\S]*FOR SHARE/u.test(statement.text) ? 1 : 0;
        deliveryWrites += writesDeliveries(statement) ? 1 : 0;
      },
    );

    const useCases = messageBatchUseCases({
      ...testWebhookFanOut(),
      unitOfWork: new PostgresSubmissionUnitOfWork(recorded),
      batches: new PostgresMessageBatchRepository(pool),
      clock: new FakeClock(),
      ids: uuidIdGenerator,
      webhooks,
    });

    await useCases.submit({
      accountId,
      idempotencyKey: `batch-${randomUUID()}`,
      items: Array.from(
        { length: count },
        () => SMS,
      ),
      respondMessage: () => RESPONSE,
      respondBatch: () => RESPONSE,
    });

    expect(webhookReads).toBe(1);
    expect(deliveryWrites).toBe(1);

    // Two events per message, accepted and queued, each delivered once to the one webhook.
    expect(await statesOf(webhook)).toEqual(Array.from(
      { length: count * 2 },
      () => 'pending -',
    ));
  });
});

describe('PostgresWebhookRepository.delete and the deliveries', () => {
  it('cancels the pending deliveries of the deleted webhook only, leaving a settled one and another webhook\'s as they are', async () => {
    const accountId = await existingAccount();

    const deleted = await storeWebhook(
      webhooks,
      accountId,
    );

    const kept = await storeWebhook(
      webhooks,
      accountId,
    );

    const writer = new PostgresWebhookDeliveryWriter(pool);

    const first = deliveriesTo(
      newMessage(accountId),
      [
        deleted,
        kept,
      ],
    );

    const second = deliveriesTo(
      newMessage(accountId),
      [deleted],
    );

    await writer.addMany([
      ...first,
      ...second,
    ]);

    await pool.query(
      "UPDATE webhook_deliveries SET status = 'delivered' WHERE id = $1",
      [second[0]?.id],
    );

    expect(await deleteWebhook(
      deleted,
      deleted.version + 1,
    )).toBe(false);

    expect((await statesOf(deleted)).toSorted((
      left,
      right,
    ) => left.localeCompare(right))).toEqual([
      'delivered -',
      'pending -',
    ]);

    expect(await deleteWebhook(deleted)).toBe(true);

    expect((await statesOf(deleted)).toSorted((
      left,
      right,
    ) => left.localeCompare(right))).toEqual([
      'cancelled webhook_deleted',
      'delivered -',
    ]);

    expect(await statesOf(kept)).toEqual(['pending -']);
  });

  it('waits for a fan-out that read the webhook, then cancels the deliveries it committed', async () => {
    const accountId = await existingAccount();

    const webhook = await storeWebhook(
      webhooks,
      accountId,
    );

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const live = await new PostgresLiveWebhookReader(client).liveOf([accountId]);

      expect(live.map((found) => found.id)).toEqual([webhook.id]);

      const deleting = deleteWebhook(webhook);

      while (!await isDeleteWaiting()) {
        await nextTurn();
      }

      await new PostgresWebhookDeliveryWriter(client).addMany(deliveriesTo(
        newMessage(accountId),
        [webhook],
      ));

      await client.query('COMMIT');

      expect(await deleting).toBe(true);
    } finally {
      client.release();
    }

    expect(await statesOf(webhook)).toEqual(['cancelled webhook_deleted']);
  });
});
