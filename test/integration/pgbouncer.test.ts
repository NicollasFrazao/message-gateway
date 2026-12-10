import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { OutboxEntry } from '../../src/application/ports.js';
import { runMaintenance } from '../../src/application/maintenance.js';
import { createPool } from '../../src/infrastructure/database.js';
import { migrate } from '../../src/infrastructure/migrate.js';
import { PostgresDatabaseMaintenance } from '../../src/infrastructure/postgres-database-maintenance.js';
import { PostgresIdempotencyStore } from '../../src/infrastructure/postgres-idempotency-store.js';
import { PostgresMessageRepository } from '../../src/infrastructure/postgres-message-repository.js';
import { PostgresOptOutRepository } from '../../src/infrastructure/postgres-opt-out-repository.js';
import { PostgresSubmissionUnitOfWork } from '../../src/infrastructure/postgres-submission-unit-of-work.js';
import { PostgresWebhookRepository } from '../../src/infrastructure/postgres-webhook-repository.js';
import { idempotencyStoreContract } from '../contract/idempotency-store.contract.js';
import { messageQueueContract } from '../contract/message-queue.contract.js';
import { submissionUnitOfWorkContract } from '../contract/submission-unit-of-work.contract.js';
import { FakeClock } from '../support/fakes.js';
import { committedDeliveries, createScratchDatabase, pgbouncerPool, testPool } from './helpers.js';
import { integrationApp, type IntegrationApp } from './http/setup.js';
import { postgresQueueFixture } from './message-queue-fixture.js';

// The same paths the API and the worker take in the docker compose, through
// PgBouncer in transaction mode, where the server connection behind a client
// may change between transactions. Runs only when PGBOUNCER_URL is set
// (`docker compose up -d --wait`, then
// PGBOUNCER_URL=postgres://gateway:gateway@localhost:6432/gateway).
const pgbouncerUrl = inject('pgbouncerUrl');

describe.skipIf(pgbouncerUrl === '')('through PgBouncer in transaction mode', () => {
  // The direct pool sets data up and reads it back; the bouncer pool is the one under test.
  let direct: pg.Pool;
  let bouncer: pg.Pool;

  beforeAll(() => {
    direct = testPool();
    bouncer = pgbouncerPool(5);
  });

  afterAll(async () => {
    await bouncer.end();
    await direct.end();
  });

  /** A row in `accounts`, inserted directly, for keys and messages to belong to. */
  async function existingAccount(): Promise<string> {
    const id = `acct-${randomUUID()}`;

    await direct.query(
      "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Bouncer', 1, 1)",
      [id],
    );

    return id;
  }

  /** The outbox entries of a message, read directly. */
  async function entriesOf(messageId: string): Promise<OutboxEntry[]> {
    const { rows } = await direct.query<{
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

  it('is a PgBouncer whose pool mode is transaction', async () => {
    const url = new URL(pgbouncerUrl);

    url.pathname = '/pgbouncer';

    const admin = new pg.Client({ connectionString: url.toString() });

    await admin.connect();

    try {
      const { rows } = await admin.query<{
        key: string;
        value: string;
      }>('SHOW CONFIG');

      expect(rows.find((row) => row.key === 'pool_mode')?.value).toBe('transaction');
    } finally {
      await admin.end();
    }
  });

  describe('IdempotencyStore', () => {
    it.each(idempotencyStoreContract)('$name', async ({ check }) => {
      await check({
        store: new PostgresIdempotencyStore(bouncer),
        existingAccount,
      });
    });
  });

  describe('SubmissionUnitOfWork', () => {
    it.each(submissionUnitOfWorkContract)('$name', async ({ check }) => {
      await check({
        unitOfWork: new PostgresSubmissionUnitOfWork(bouncer),
        existingAccount,
        messages: new PostgresMessageRepository(bouncer),
        idempotency: new PostgresIdempotencyStore(bouncer),
        optOuts: new PostgresOptOutRepository(bouncer),
        entriesOf,
        webhooks: new PostgresWebhookRepository(direct),
        deliveries: async (messageId) => committedDeliveries(
          direct,
          messageId,
        ),
      });
    });
  });

  describe('POST /v1/messages', () => {
    let subject: IntegrationApp;

    beforeAll(async () => {
      subject = await integrationApp(bouncer);
    });

    afterAll(async () => {
      await subject.app.close();
    });

    it('stores one message and one outbox row for 20 concurrent requests with one key', async () => {
      const created = await subject.newAccount('Bouncer Concurrent Ltd');

      const responses = await Promise.all(Array.from(
        { length: 20 },
        () => subject.client.inject({
          method: 'POST',
          url: '/v1/messages',
          headers: {
            authorization: `Bearer ${created.apiKey}`,
            'idempotency-key': 'one-key',
          },
          payload: {
            channel: 'sms',
            recipient: '+55 11 98765-4321',
            content: { text: 'Your code is 1234' },
          },
        }),
      ));

      const accepted = responses.filter((response) => response.statusCode === 201);
      const inFlight = responses.filter((response) => response.statusCode === 409);

      expect(accepted.length + inFlight.length).toBe(20);
      expect(accepted.length).toBeGreaterThanOrEqual(1);
      expect(new Set(accepted.map((response) => response.body)).size).toBe(1);

      const { rows: [counts] } = await direct.query<{
        messages: number;
        outbox: number;
      }>(
        `SELECT (SELECT count(*) FROM messages WHERE account_id = $1)::int AS messages,
                (SELECT count(*) FROM outbox WHERE partition_key = $1)::int AS outbox`,
        [created.account.id],
      );

      expect(counts).toEqual({
        messages: 1,
        outbox: 1,
      });
    });
  });

  describe('the maintenance lock', () => {
    it('lets exactly one of two concurrent runs through', async () => {
      const maintenance = new PostgresDatabaseMaintenance(bouncer);
      let release = (): void => undefined;

      const released = new Promise<void>((resolve) => {
        release = resolve;
      });

      const runs = [
        maintenance.runExclusively(async () => {
          await released;

          return 'ran';
        }),
        maintenance.runExclusively(async () => {
          await released;

          return 'ran';
        }),
      ];

      // Whichever takes the lock second answers at once; the other waits for the release.
      const skipped = await Promise.race(runs);

      release();

      expect(skipped).toBeUndefined();
      expect(await Promise.all(runs)).toContain('ran');
    });

    it('is released when the work fails, so the next run takes it', async () => {
      const maintenance = new PostgresDatabaseMaintenance(bouncer);

      await expect(maintenance.runExclusively(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');

      expect(await maintenance.runExclusively(() => Promise.resolve('ran'))).toBe('ran');
    });

    it('runs maintenance on a pool of two, the size npm run maintenance opens', async () => {
      const scratch = await createScratchDatabase(direct);

      const scratchPool = pgbouncerPool(
        2,
        new URL(scratch.url).pathname.slice(1),
      );

      try {
        // Migrations take a session lock, so they go to PostgreSQL directly, as npm run migrate does.
        const directScratch = createPool(
          scratch.url,
          1,
        );

        try {
          await migrate(directScratch);
        } finally {
          await directScratch.end();
        }

        const outcome = await runMaintenance({
          maintenance: new PostgresDatabaseMaintenance(scratchPool),
          clock: new FakeClock(new Date()),
          retentionMonths: 6,
        });

        expect(outcome.status).toBe('ran');
      } finally {
        await scratchPool.end();
        await scratch.drop();
      }
    });
  });

  describe('MessageQueue', () => {
    // Each claim and each verdict is one autocommitted statement, so a claim holds no lock past
    // itself and the consumers may land on any server connection.
    it.each(messageQueueContract)('$name', async ({ check }) => {
      const scratch = await createScratchDatabase(direct);

      const scratchPool = pgbouncerPool(
        10,
        new URL(scratch.url).pathname.slice(1),
      );

      try {
        const directScratch = createPool(
          scratch.url,
          1,
        );

        try {
          await migrate(directScratch);
        } finally {
          await directScratch.end();
        }

        await check(await postgresQueueFixture(scratchPool));
      } finally {
        await scratchPool.end();
        await scratch.drop();
      }
    });
  });
});
