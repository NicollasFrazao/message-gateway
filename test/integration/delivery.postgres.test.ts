import type pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { deliverMessage } from '../../src/application/deliver-message.js';
import type { ProviderResponse } from '../../src/application/ports.js';
import { createPool } from '../../src/infrastructure/database.js';
import { migrate } from '../../src/infrastructure/migrate.js';
import { PostgresMessageRepository } from '../../src/infrastructure/postgres-message-repository.js';
import { PostgresOutbox } from '../../src/infrastructure/postgres-outbox.js';
import { QUEUE_TIMING } from '../contract/message-queue.contract.js';
import { deferred, FakeClock, ManualTimer } from '../support/fakes.js';
import { ACCEPTED_AT, newMessage } from '../support/messages.js';
import { ScriptedProvider } from '../support/scripted-provider.js';
import type { DrainSetup } from './delivery-fixture.js';
import { deliveryDependencies, startDrain, stopDrain, until, untilDrained } from './delivery-fixture.js';
import { createScratchDatabase, testPool } from './helpers.js';

// Each case runs on a database of its own, so its drains see only the rows it added, and on a pool
// large enough for several workers to claim and commit at once.
const POOL_SIZE = 10;

const ACCOUNT_ID = 'acct-delivery';

const TRANSIENT: ProviderResponse = {
  kind: 'transient_error',
  reason: 'simulated_transient_failure',
};

const admin = testPool();

afterAll(async () => {
  await admin.end();
});

/** What a case works with: a migrated scratch database with the account, and the time of its drains. */
interface Case {
  readonly pool: pg.Pool;
  readonly clock: FakeClock;
  readonly timer: ManualTimer;
  /** Adds `count` queued SMS of the account with their outbox rows, due now; gives their ids. */
  readonly addQueued: (count: number) => Promise<string[]>;
  /** The event types of the message, in `seq` order. */
  readonly eventTypes: (messageId: string) => Promise<string[]>;
  /** The status of the message. */
  readonly statusOf: (messageId: string) => Promise<string | undefined>;
}

/** Runs `work` on a new migrated database, dropped afterwards. */
async function withCase(work: (subject: Case) => Promise<void>): Promise<void> {
  const scratch = await createScratchDatabase(admin);

  const pool = createPool(
    scratch.url,
    POOL_SIZE,
  );

  try {
    await migrate(pool);

    await pool.query(
      "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Delivery', 1, 1)",
      [ACCOUNT_ID],
    );

    const messages = new PostgresMessageRepository(pool);
    const outbox = new PostgresOutbox(pool);

    await work({
      pool,
      clock: new FakeClock(ACCEPTED_AT),
      timer: new ManualTimer(),
      addQueued: async (count) => {
        const ids: string[] = [];

        for (let index = 0; index < count; index += 1) {
          const message = newMessage(ACCOUNT_ID);

          await messages.insert(message);

          await outbox.add({
            messageId: message.id,
            messageCreatedAt: message.acceptedAt,
            partitionKey: ACCOUNT_ID,
            availableAt: message.acceptedAt,
          });

          ids.push(message.id);
        }

        return ids;
      },
      eventTypes: async (messageId) => {
        const { rows } = await pool.query<{ type: string }>(
          'SELECT type FROM message_events WHERE message_id = $1 ORDER BY seq',
          [messageId],
        );

        return rows.map((row) => row.type);
      },
      statusOf: async (messageId) => {
        const { rows: [row] } = await pool.query<{ status: string }>(
          'SELECT status FROM messages WHERE id = $1',
          [messageId],
        );

        return row?.status;
      },
    });
  } finally {
    await pool.end();
    await scratch.drop();
  }
}

/** The SMS providers of a case: a primary that answers `script`, then accepts, and a backup that accepts. */
function smsProviders(script: readonly ProviderResponse[] = []): [ScriptedProvider, ScriptedProvider] {
  return [
    new ScriptedProvider(
      'sms_primary',
      'sms',
      script,
    ),
    new ScriptedProvider(
      'sms_backup',
      'sms',
    ),
  ];
}

describe('delivery through the PostgreSQL outbox', () => {
  it('retries a provider that failed once, then the message is sent, with every event recorded', async () => {
    await withCase(async ({
      pool,
      clock,
      timer,
      addQueued,
      eventTypes,
      statusOf,
    }) => {
      const [id = ''] = await addQueued(1);
      const providers = smsProviders([TRANSIENT]);

      const setup: DrainSetup = {
        pool,
        clock,
        timer,
        providers,
      };

      const drain = startDrain(
        setup,
        2,
      );

      await untilDrained(setup);

      const summary = await stopDrain(
        drain,
        timer,
      );

      expect(await statusOf(id)).toBe('sent');

      expect(await eventTypes(id)).toEqual([
        'accepted',
        'queued',
        'sending',
        'queued',
        'sending',
        'sent',
      ]);

      expect(providers.map((provider) => provider.calls.map((call) => call.idempotencyKey))).toEqual([
        [`${id}:1`],
        [`${id}:2`],
      ]);

      expect(summary).toMatchObject({
        acked: 1,
        retried: 1,
        lostLeases: 0,
      });

      expect(drain.incidents).toEqual([]);
    });
  });

  it('never sends the same message twice with several workers on one database', async () => {
    await withCase(async ({
      pool,
      clock,
      timer,
      addQueued,
      statusOf,
    }) => {
      const ids = await addQueued(40);

      const providers = smsProviders([
        TRANSIENT,
        TRANSIENT,
        TRANSIENT,
      ]);

      const setup: DrainSetup = {
        pool,
        clock,
        timer,
        providers,
      };

      const drains = [
        1,
        2,
        3,
      ].map(() => startDrain(
        setup,
        4,
      ));

      await untilDrained(setup);

      for (const drain of drains) {
        await stopDrain(
          drain,
          timer,
        );
      }

      const keys = providers.flatMap((provider) => provider.calls.map((call) => call.idempotencyKey));

      // One call per message and attempt: 40 first attempts and the 3 retries.
      expect(keys).toHaveLength(43);
      expect(new Set(keys).size).toBe(43);

      for (const id of ids) {
        expect(await statusOf(id)).toBe('sent');
      }

      expect(drains.flatMap((drain) => drain.incidents)).toEqual([]);
    });
  });

  it('acknowledges a message redelivered after the sent commit without calling the provider again', async () => {
    await withCase(async ({
      pool,
      clock,
      timer,
      addQueued,
      eventTypes,
    }) => {
      const [id = ''] = await addQueued(1);
      const providers = smsProviders();

      const setup: DrainSetup = {
        pool,
        clock,
        timer,
        providers,
      };

      const dependencies = deliveryDependencies(setup);
      let isCrashed = false;

      // The worker commits `sent`, then dies before its ack: the row comes back.
      const drain = startDrain(
        setup,
        1,
        async (delivery) => {
          const verdict = await deliverMessage(
            dependencies,
            delivery,
          );

          if (!isCrashed) {
            isCrashed = true;

            throw new Error('crash before the ack');
          }

          return verdict;
        },
      );

      await until(
        timer,
        () => Promise.resolve(isCrashed),
      );

      clock.advance(QUEUE_TIMING.failureRetryDelayMs);
      await untilDrained(setup);

      await stopDrain(
        drain,
        timer,
      );

      expect(providers[0].calls).toHaveLength(1);

      expect(await eventTypes(id)).toEqual([
        'accepted',
        'queued',
        'sending',
        'sent',
      ]);
    });
  });

  it('delivers the message of a crashed worker once its lease expires, with the same key and one send', async () => {
    await withCase(async ({
      pool,
      clock,
      timer,
      addQueued,
      eventTypes,
    }) => {
      const [id = ''] = await addQueued(1);
      const providers = smsProviders();
      const [primary] = providers;
      const hung = deferred<undefined>();
      const called = deferred<undefined>();

      primary.beforeAnswer = () => {
        primary.beforeAnswer = () => Promise.resolve();
        called.resolve(undefined);

        return hung.promise;
      };

      const setup: DrainSetup = {
        pool,
        clock,
        timer,
        providers,
      };

      // The crashed worker: its call never answers, and its only slot stays taken.
      const crashed = startDrain(
        setup,
        1,
      );

      await called.promise;

      const survivor = startDrain(
        setup,
        1,
      );

      clock.advance(QUEUE_TIMING.leaseMs);
      await untilDrained(setup);

      expect(primary.calls.map((call) => call.idempotencyKey)).toEqual([
        `${id}:1`,
        `${id}:1`,
      ]);

      expect(primary.sends).toEqual([`${id}:1`]);

      expect(await eventTypes(id)).toEqual([
        'accepted',
        'queued',
        'sending',
        'sent',
      ]);

      // The crashed worker's late verdict is fenced off.
      hung.resolve(undefined);

      await until(
        timer,
        () => Promise.resolve(crashed.incidents.some((incident) => incident.kind === 'lost_lease')),
      );

      await stopDrain(
        crashed,
        timer,
      );

      expect((await stopDrain(
        survivor,
        timer,
      )).acked).toBe(1);
    });
  });

  it('releases the row of a delivery still in flight at the shutdown deadline, and the next worker resumes it', async () => {
    await withCase(async ({
      pool,
      clock,
      timer,
      addQueued,
      eventTypes,
      statusOf,
    }) => {
      const [id = ''] = await addQueued(1);
      const providers = smsProviders();
      const [primary] = providers;
      const slow = deferred<undefined>();
      const called = deferred<undefined>();

      primary.beforeAnswer = () => {
        primary.beforeAnswer = () => Promise.resolve();
        called.resolve(undefined);

        return slow.promise;
      };

      const setup: DrainSetup = {
        pool,
        clock,
        timer,
        providers,
      };

      const stopping = startDrain(
        setup,
        1,
      );

      await called.promise;

      // SIGTERM: the drain stops claiming and the deadline passes with the call still in flight.
      const summary = await stopDrain(
        stopping,
        timer,
      );

      expect(summary.released).toBe(1);
      expect(await statusOf(id)).toBe('sending');

      const { rows: [row] } = await pool.query<{ is_claimed: boolean }>('SELECT locked_until IS NOT NULL AS is_claimed FROM outbox');

      expect(row?.is_claimed).toBe(false);

      const next = startDrain(
        setup,
        1,
      );

      await untilDrained(setup);

      await stopDrain(
        next,
        timer,
      );

      // The stopped worker's call never answers: that process is gone.
      expect(primary.sends).toEqual([`${id}:1`]);

      expect(await eventTypes(id)).toEqual([
        'accepted',
        'queued',
        'sending',
        'sent',
      ]);
    });
  });

  it('fails a message whose deadline passed while it waited in the outbox', async () => {
    await withCase(async ({
      pool,
      clock,
      timer,
      addQueued,
      statusOf,
    }) => {
      const [id = ''] = await addQueued(1);
      const providers = smsProviders();

      const setup: DrainSetup = {
        pool,
        clock,
        timer,
        providers,
        messageTtlSeconds: 60,
      };

      clock.advance(60_000);

      const drain = startDrain(
        setup,
        1,
      );

      await untilDrained(setup);

      await stopDrain(
        drain,
        timer,
      );

      expect(await statusOf(id)).toBe('failed');
      expect(providers[0].calls).toEqual([]);

      const { rows: [event] } = await pool.query<{ reason: string }>(
        'SELECT reason FROM message_events WHERE message_id = $1 ORDER BY seq DESC LIMIT 1',
        [id],
      );

      expect(event?.reason).toBe('expired');
    });
  });
});
