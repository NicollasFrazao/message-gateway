import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresQueueStats } from '../../../src/infrastructure/postgres-queue-stats.js';
import { FakeClock } from '../../support/fakes.js';
import { testPool } from '../helpers.js';
import { integrationApp } from './setup.js';

/** The threshold of this file; far shorter than the default of `integrationApp`. */
const MAX_QUEUE_LAG_SECONDS = 1800;

const pool = testPool();

/** The clock the snapshot cache is measured on, moved past the cache between steps. */
const clock = new FakeClock();

const subject = await integrationApp(
  pool,
  {
    queueStats: new PostgresQueueStats(
      pool,
      clock,
    ),
    maxQueueLagSeconds: MAX_QUEUE_LAG_SECONDS,
  },
);

// Other files leave rows due on fixed dates in the past, older than any threshold; every test
// reads the outbox per account, and the files run one after another, so emptying it here is safe.
beforeAll(async () => {
  await pool.query('DELETE FROM outbox');
});

afterAll(async () => {
  await subject.app.close();
  await pool.end();
});

const SMS = {
  channel: 'sms',
  recipient: '+55 11 98765-4321',
  content: { text: 'Your code is 1234' },
};

/** `POST /v1/messages` of an SMS with `idempotencyKey`, through the conformance client. */
function submit(
  authorization: string,
  idempotencyKey: string,
) {
  return subject.client.inject({
    method: 'POST',
    url: '/v1/messages',
    headers: {
      authorization,
      'idempotency-key': idempotencyKey,
    },
    payload: SMS,
  });
}

/** Moves the due time of every outbox row of `accountId` to `secondsAgo` before the database's now. */
async function backDate(
  accountId: string,
  secondsAgo: number,
): Promise<void> {
  await pool.query(
    'UPDATE outbox SET available_at = now() - make_interval(secs => $2) WHERE partition_key = $1',
    [
      accountId,
      secondsAgo,
    ],
  );
}

describe('backpressure from the outbox lag', () => {
  it('accepts submissions below the threshold, then refuses them with 503 and Retry-After past it, while reads still answer', async () => {
    const account = await subject.newAccount('Backpressure');
    const authorization = `Bearer ${account.apiKey}`;

    try {
      const accepted = await submit(
        authorization,
        'below',
      );

      expect(accepted.statusCode).toBe(201);

      await backDate(
        account.account.id,
        MAX_QUEUE_LAG_SECONDS + 100,
      );

      clock.advance(1000);

      const refused = await submit(
        authorization,
        'past',
      );

      const read = await subject.client.inject({
        method: 'GET',
        url: '/v1/messages',
        headers: { authorization },
      });

      expect(refused.statusCode).toBe(503);
      expect(refused.headers['retry-after']).toBe('10');
      expect(refused.headers.ratelimit).toBeDefined();
      expect(refused.json()).toMatchObject({ code: 'queue_lagging' });
      expect(read.statusCode).toBe(200);

      await backDate(
        account.account.id,
        MAX_QUEUE_LAG_SECONDS - 100,
      );

      clock.advance(1000);

      const acceptedAgain = await submit(
        authorization,
        'below-again',
      );

      expect(acceptedAgain.statusCode).toBe(201);
    } finally {
      await backDate(
        account.account.id,
        0,
      );
    }
  });
});
