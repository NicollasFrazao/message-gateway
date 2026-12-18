import { createHash } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  ApiKeyRepository,
  DatabaseMaintenance,
  DeliveryUnitOfWork,
  IdempotencyStore,
  MessageQueue,
  MessageRepository,
  OptOutRepository,
  QueueStats,
} from '../../src/application/ports.js';
import { createPool } from '../../src/infrastructure/database.js';
import { migrate } from '../../src/infrastructure/migrate.js';
import { PostgresApiKeyRepository } from '../../src/infrastructure/postgres-api-key-repository.js';
import { PostgresDatabaseMaintenance } from '../../src/infrastructure/postgres-database-maintenance.js';
import { PostgresDeliveryUnitOfWork } from '../../src/infrastructure/postgres-delivery-unit-of-work.js';
import { PostgresIdempotencyStore } from '../../src/infrastructure/postgres-idempotency-store.js';
import { PostgresMessageQueue } from '../../src/infrastructure/postgres-message-queue.js';
import { PostgresMessageRepository } from '../../src/infrastructure/postgres-message-repository.js';
import { PostgresOptOutRepository } from '../../src/infrastructure/postgres-opt-out-repository.js';
import { PostgresQueueStats } from '../../src/infrastructure/postgres-queue-stats.js';
import { FakeClock, ManualTimer } from '../support/fakes.js';
import type { ScratchDatabase, Statement } from './helpers.js';
import { createScratchDatabase, recording, testPool } from './helpers.js';

// The hot queries of the repositories, planned against 100,000 messages spread over six months, with
// their events, outbox rows, opt-outs, idempotency keys and API keys, and 20,000 webhook deliveries
// with their attempts. Each query runs once through its repository, which records the statement it
// sends; the test then asks PostgreSQL for the plan of that exact statement and parameters, and reads
// pg_stat_user_indexes before and after the run.

const MESSAGE_COUNT = 100_000;
const ACCOUNT_COUNT = 200;
const SEED_TIMEOUT_MS = 180_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Below this many estimated rows, a sequential scan is the right plan, not a missing index. */
const LARGE_RELATION_ROWS = 1000;

const INDEX_SCANS = new Set([
  'Index Scan',
  'Index Only Scan',
  'Bitmap Index Scan',
]);

/** The tables the hot queries read, whose every index must earn its place. */
const REVIEWED_TABLES = [
  'accounts',
  'api_keys',
  'opt_outs',
  'messages',
  'message_events',
  'outbox',
  'idempotency_keys',
  'webhook_deliveries',
  'webhook_delivery_attempts',
];

/**
 * The account every hot query reads: the large one, with half of every table, where reading the
 * wrong index costs the most. The other half is spread over the 199 other accounts.
 */
const ACCOUNT = 'acct-0';

/** A message of {@link ACCOUNT}, in batch `batch-30`, created about four months ago. */
const MESSAGE_ID = 'msg-30010';

/** The provider every seeded attempt went through. */
const SEEDED_PROVIDER = 'simulated';

/** The provider message id of `msg-30025`, a `sent` message about four months old. */
const SENT_PROVIDER_MESSAGE_ID = 'simulated-30025';

/** The statements that begin and end a transaction, which have no plan. */
const TRANSACTION_CONTROL = /^\s*(BEGIN|COMMIT|ROLLBACK)\b/u;

/** A node of an `EXPLAIN (FORMAT JSON)` plan, with the fields the assertions read. */
interface PlanNode {
  readonly 'Node Type': string;
  readonly 'Relation Name'?: string;
  readonly 'Index Name'?: string;
  readonly Plans?: readonly PlanNode[];
}

/** What a plan scans: the root index of each index scan, and the large relations read sequentially. */
interface PlanScans {
  readonly indexes: readonly string[];
  readonly largeSequentialScans: readonly string[];
}

/** The repositories the hot queries go through, all on one recording connection. */
interface Repositories {
  readonly messages: MessageRepository;
  readonly optOuts: OptOutRepository;
  readonly idempotency: IdempotencyStore;
  readonly apiKeys: ApiKeyRepository;
  readonly queueStats: QueueStats;
  readonly maintenance: DatabaseMaintenance;
  readonly queue: MessageQueue;
  readonly deliveries: DeliveryUnitOfWork;
}

/** A hot query, how to run it through its repository, and the indexes its plan must scan. */
interface HotQuery {
  readonly name: string;
  readonly expectedIndexes: readonly string[];
  readonly run: (repositories: Repositories) => Promise<unknown>;
}

const NOW = new Date();

/** Where a page of the account's messages resumes: two months back. */
const CURSOR = {
  createdAt: new Date(NOW.getTime() - 60 * DAY_MS),
  id: 'msg-60010',
};

const HOT_QUERIES: readonly HotQuery[] = [
  {
    name: 'messages: find by id',
    expectedIndexes: [
      'messages_pkey',
      'message_events_pkey',
    ],
    run: ({ messages }) => messages.findById(
      ACCOUNT,
      MESSAGE_ID,
    ),
  },
  {
    name: 'messages: list events',
    expectedIndexes: [
      'messages_pkey',
      'message_events_pkey',
    ],
    run: ({ messages }) => messages.listEvents(
      ACCOUNT,
      MESSAGE_ID,
      { limit: 50 },
    ),
  },
  {
    name: 'messages: list events after a cursor',
    expectedIndexes: [
      'messages_pkey',
      'message_events_pkey',
    ],
    run: ({ messages }) => messages.listEvents(
      ACCOUNT,
      MESSAGE_ID,
      {
        after: 1,
        limit: 50,
      },
    ),
  },
  {
    name: 'messages: list',
    expectedIndexes: ['messages_account_created'],
    run: ({ messages }) => messages.list({
      accountId: ACCOUNT,
      limit: 50,
    }),
  },
  {
    name: 'messages: list by status and channel',
    expectedIndexes: ['messages_account_created'],
    run: ({ messages }) => messages.list({
      accountId: ACCOUNT,
      status: 'failed',
      channel: 'sms',
      limit: 50,
    }),
  },
  {
    name: 'messages: list by batch',
    expectedIndexes: ['messages_account_batch_created'],
    run: ({ messages }) => messages.list({
      accountId: ACCOUNT,
      batchId: 'batch-30',
      limit: 50,
    }),
  },
  {
    name: 'messages: list within a period',
    expectedIndexes: ['messages_account_created'],
    run: ({ messages }) => messages.list({
      accountId: ACCOUNT,
      createdFrom: new Date(NOW.getTime() - 90 * DAY_MS),
      createdTo: new Date(NOW.getTime() - 30 * DAY_MS),
      limit: 50,
    }),
  },
  {
    name: 'messages: list after a cursor',
    expectedIndexes: ['messages_account_created'],
    run: ({ messages }) => messages.list({
      accountId: ACCOUNT,
      before: CURSOR,
      limit: 50,
    }),
  },
  {
    name: 'messages: list by channel after a cursor',
    expectedIndexes: ['messages_account_created'],
    run: ({ messages }) => messages.list({
      accountId: ACCOUNT,
      channel: 'email',
      before: CURSOR,
      limit: 50,
    }),
  },
  {
    name: 'opt-outs: check one recipient',
    expectedIndexes: ['opt_outs_account_id_channel_recipient_key'],
    run: ({ optOuts }) => optOuts.isOptedOut(
      ACCOUNT,
      'sms',
      '+5511000000214',
    ),
  },
  {
    name: 'opt-outs: check the recipients of a batch',
    expectedIndexes: ['opt_outs_account_id_channel_recipient_key'],
    run: ({ optOuts }) => optOuts.findOptedOut(
      ACCOUNT,
      [
        {
          channel: 'sms',
          recipient: '+5511000000214',
        },
        {
          channel: 'email',
          recipient: 'user216@example.com',
        },
        {
          channel: 'push',
          recipient: 'device-token-unknown',
        },
      ],
    ),
  },
  {
    name: 'idempotency: find a message key',
    expectedIndexes: ['idempotency_keys_pkey'],
    run: ({ idempotency }) => idempotency.find(
      ACCOUNT,
      'key-49810',
    ),
  },
  {
    name: 'idempotency: find the keys of a batch',
    expectedIndexes: ['idempotency_keys_pkey'],
    run: ({ idempotency }) => idempotency.findMany(
      ACCOUNT,
      [
        {
          namespace: 'batch',
          key: 'key-49850',
        },
        {
          namespace: 'message',
          key: 'key-49810',
        },
        {
          namespace: 'message',
          key: 'key-unknown',
        },
      ],
    ),
  },
  {
    name: 'api keys: find by hash',
    // accounts holds 200 rows, a few pages: joining it by a sequential scan is the cheaper plan.
    expectedIndexes: ['api_keys_key_hash_key'],
    run: ({ apiKeys }) => apiKeys.findActiveByHash(sha256('key-0')),
  },
  {
    name: 'queue stats: snapshot',
    expectedIndexes: ['outbox_available_at'],
    run: ({ queueStats }) => queueStats.snapshot(),
  },
  {
    name: 'maintenance: expire idempotency keys',
    expectedIndexes: ['idempotency_keys_created_at'],
    // An hour and a half of the 41 and a half the seed spans: one batch, as an hourly run deletes.
    run: ({ maintenance }) => maintenance.expireIdempotencyKeys(new Date(NOW.getTime() - 40 * 60 * 60 * 1000)),
  },
  {
    name: 'maintenance: delete delivered webhook deliveries',
    // The batch is picked by the partial index, oldest delivered first; it and its attempts go by primary key.
    expectedIndexes: [
      'webhook_deliveries_delivered_updated_at',
      'webhook_delivery_attempts_pkey',
      'webhook_deliveries_pkey',
    ],
    // A day of the 60 the seed spans, past the 30 days: one batch, as an hourly run deletes after a backlog.
    run: ({ maintenance }) => maintenance.deleteDeliveredWebhookDeliveries(new Date(NOW.getTime() - 59 * DAY_MS)),
  },
  {
    name: 'delivery: load by provider message',
    // No partition key: every month's partition of the index is probed, and the newest match kept.
    expectedIndexes: ['messages_provider_message'],
    run: ({ deliveries }) => deliveries.run(async (scope) => scope.loadByProviderMessage({
      provider: SEEDED_PROVIDER,
      providerMessageId: SENT_PROVIDER_MESSAGE_ID,
    })),
  },
  {
    name: 'queue: claim due rows',
    // The claim walks the due rows earliest first; the release that ends the run finds its row by key.
    expectedIndexes: [
      'outbox_available_at',
      'outbox_pkey',
    ],
    run: ({ queue }) => {
      const controller = new AbortController();

      return queue.consume(
        () => {
          controller.abort();

          return Promise.resolve([{ kind: 'release' }]);
        },
        {
          concurrency: 8,
          signal: controller.signal,
          shutdownDeadlineMs: 10_000,
        },
      );
    },
  },
];

const admin = testPool();
let scratch: ScratchDatabase;
let pool: pg.Pool;
const recorded = new Map<string, Statement[]>();
const scans = new Map<string, PlanScans>();
let scansBefore: Map<string, number>;
let scansAfter: Map<string, number>;

/** The SHA-256 of `text`, as `api_keys` stores a key. */
function sha256(text: string): Buffer {
  return createHash('sha256').update(text).digest();
}

/** Every node of a plan, the plan itself included. */
function nodesOf(node: PlanNode): PlanNode[] {
  return [
    node,
    ...(node.Plans ?? []).flatMap(nodesOf),
  ];
}

/** Plans `statement` and names, through the catalog, what it scans: a partition's index by its parent's name. */
async function scansOf(statement: Statement): Promise<PlanScans> {
  const { rows: [explained] } = await pool.query<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
    `EXPLAIN (FORMAT JSON) ${statement.text}`,
    [...statement.values],
  );

  const nodes = nodesOf(explained?.['QUERY PLAN'][0].Plan ?? { 'Node Type': 'none' });

  const indexNames = nodes
    .filter((node) => INDEX_SCANS.has(node['Node Type']))
    .map((node) => node['Index Name'] ?? '');

  const sequentialNames = nodes
    .filter((node) => node['Node Type'] === 'Seq Scan')
    .map((node) => node['Relation Name'] ?? '');

  const { rows: indexes } = await pool.query<{ root: string }>(
    `SELECT DISTINCT COALESCE(pg_partition_root(to_regclass(name)), to_regclass(name))::text AS root
       FROM unnest($1::text[]) AS name`,
    [indexNames],
  );

  const { rows: large } = await pool.query<{ name: string }>(
    `SELECT name
       FROM unnest($1::text[]) AS name
       JOIN pg_class relation ON relation.oid = to_regclass(name)
      WHERE relation.reltuples >= $2`,
    [
      sequentialNames,
      LARGE_RELATION_ROWS,
    ],
  );

  return {
    indexes: indexes.map((row) => row.root),
    largeSequentialScans: large.map((row) => row.name),
  };
}

/** The scans of every index of the reviewed tables, a partitioned index counted as the sum of its partitions'. */
async function indexScans(): Promise<Map<string, number>> {
  const { rows } = await pool.query<{
    index: string;
    scans: string;
  }>(
    `SELECT COALESCE(pg_partition_root(stats.indexrelid), stats.indexrelid)::regclass::text AS index,
            sum(stats.idx_scan) AS scans
       FROM pg_stat_user_indexes stats
      WHERE COALESCE(pg_partition_root(stats.relid), stats.relid)::regclass::text = ANY ($1::text[])
      GROUP BY 1`,
    [REVIEWED_TABLES],
  );

  return new Map(rows.map((row) => [
    row.index,
    Number(row.scans),
  ]));
}

/**
 * Runs `work` on a pool of one connection and closes it, its statistics flushed first, so that
 * `pg_stat_user_indexes` read from another connection counts what `work` did.
 */
async function onOneConnection(work: (connection: pg.Pool) => Promise<void>): Promise<void> {
  const connection = createPool(
    scratch.url,
    1,
  );

  try {
    await work(connection);
    // The flush happens when the connection next goes idle, which is before this statement answers.
    await connection.query('SELECT pg_stat_force_next_flush()');
  } finally {
    await connection.end();
  }
}

/** Creates the monthly partitions the seed needs and inserts it with `INSERT … SELECT generate_series`. */
async function seed(db: pg.Pool): Promise<void> {
  for (const table of [
    'messages',
    'message_events',
  ]) {
    await db.query(
      `SELECT ensure_monthly_partition($1::regclass, month::date)
         FROM generate_series(date_trunc('month', $2::timestamptz - interval '6 months'), $2::timestamptz, interval '1 month') AS month`,
      [
        table,
        NOW,
      ],
    );
  }

  await db.query(
    `INSERT INTO accounts (id, name, rate_limit_per_sec, burst)
     SELECT 'acct-' || i, 'Account ' || i, 100, 200
       FROM generate_series(0, $1 - 1) AS i`,
    [ACCOUNT_COUNT],
  );

  // Two keys per account, the second one revoked.
  await db.query(
    `INSERT INTO api_keys (id, account_id, key_hash, key_prefix, created_at, revoked_at)
     SELECT 'key-' || i, 'acct-' || (i % $1), sha256(convert_to('key-' || i, 'UTF8')), 'mgw_' || i,
            $2::timestamptz - interval '30 days', CASE WHEN i >= $1 THEN $2::timestamptz - interval '1 day' END
       FROM generate_series(0, 2 * $1 - 1) AS i`,
    [
      ACCOUNT_COUNT,
      NOW,
    ],
  );

  // One message every 150 seconds back from now, about six months; one in ten in a batch of 100. The
  // newest 5,000 are queued: the last 200 due now, the others scheduled up to three days ahead. Of the
  // older ones, one in fifty failed and one in fifty is still sent; the provider accepted every one
  // but the failed, under an id of its own.
  await db.query(
    `INSERT INTO messages (id, account_id, batch_id, channel, recipient, content, status, attempts, last_provider,
                           provider_message_id, scheduled_at, created_at)
     SELECT 'msg-' || i,
            CASE WHEN i % 2 = 0 THEN 'acct-0' ELSE 'acct-' || (1 + i % ($2 - 1)) END,
            CASE WHEN i % 10 = 0 THEN 'batch-' || (i / 1000) END,
            (ARRAY['email', 'sms', 'push'])[i % 3 + 1],
            CASE i % 3
              WHEN 0 THEN 'user' || i || '@example.com'
              WHEN 1 THEN '+5511' || lpad(i::text, 9, '0')
              ELSE 'device-token-' || i
            END,
            '{"text":"Hi"}',
            CASE WHEN i > $1 - 5000 THEN 'queued' WHEN i % 50 = 0 THEN 'failed' WHEN i % 50 = 25 THEN 'sent' ELSE 'delivered' END,
            CASE WHEN i > $1 - 5000 THEN 0 ELSE 1 END,
            CASE WHEN i <= $1 - 5000 THEN $4::text END,
            CASE WHEN i <= $1 - 5000 AND i % 50 <> 0 THEN $4::text || '-' || i END,
            CASE WHEN i > $1 - 5000 AND i <= $1 - 200 THEN $3::timestamptz + (1 + i % 72) * interval '1 hour' END,
            $3::timestamptz - ($1 - i) * interval '150 seconds'
       FROM generate_series(1, $1) AS i`,
    [
      MESSAGE_COUNT,
      ACCOUNT_COUNT,
      NOW,
      SEEDED_PROVIDER,
    ],
  );

  await db.query(`
    INSERT INTO message_events (message_id, message_created_at, seq, type, at, attempt, provider)
    SELECT m.id, m.created_at, step.seq,
           CASE step.seq WHEN 1 THEN 'accepted' WHEN 2 THEN 'queued' ELSE m.status END,
           m.created_at + step.seq * interval '1 second',
           CASE WHEN step.seq = 3 THEN 1 END,
           CASE WHEN step.seq = 3 THEN m.last_provider END
      FROM messages m
     CROSS JOIN generate_series(1, 3) AS step(seq)
     WHERE step.seq < 3 OR m.status <> 'queued'`);

  await db.query(`
    INSERT INTO outbox (message_id, message_created_at, partition_key, available_at)
    SELECT id, created_at, account_id, COALESCE(scheduled_at, created_at)
      FROM messages
     WHERE status = 'queued'`);

  await db.query(
    `INSERT INTO opt_outs (id, account_id, channel, recipient, created_at)
     SELECT 'opt-' || i,
            CASE WHEN i % 2 = 0 THEN 'acct-0' ELSE 'acct-' || (1 + i % ($1 - 1)) END,
            (ARRAY['email', 'sms', 'push'])[i % 3 + 1],
            CASE i % 3
              WHEN 0 THEN 'user' || i || '@example.com'
              WHEN 1 THEN '+5511' || lpad(i::text, 9, '0')
              ELSE 'device-token-' || i
            END,
            $2::timestamptz - i * interval '1 minute'
       FROM generate_series(1, 20000) AS i`,
    [
      ACCOUNT_COUNT,
      NOW,
    ],
  );

  // One key every three seconds over the last 41 hours and a half; one in fifty is a batch's.
  await db.query(
    `INSERT INTO idempotency_keys (account_id, namespace, key, resource_id, fingerprint, response_status, response_headers, response_body, created_at)
     SELECT CASE WHEN i % 2 = 0 THEN 'acct-0' ELSE 'acct-' || (1 + i % ($1 - 1)) END,
            CASE WHEN i % 50 = 0 THEN 'batch' ELSE 'message' END,
            'key-' || i,
            'msg-' || i,
            'fingerprint-' || i,
            202,
            '{}',
            '{}',
            $2::timestamptz - (50000 - i) * interval '3 seconds'
       FROM generate_series(1, 50000) AS i`,
    [
      ACCOUNT_COUNT,
      NOW,
    ],
  );

  await db.query(
    `INSERT INTO webhooks (id, account_id, url, secret)
     VALUES ('wh-0', 'acct-0', 'https://example.com/hooks', 'whsec_secret')`,
  );

  // One delivery every 260 seconds over about 60 days, each with one attempt: nine in ten delivered,
  // the others failed or still pending.
  await db.query(
    `INSERT INTO webhook_deliveries (id, account_id, webhook_id, event_id, event_type, message_id, message_created_at,
                                     payload, attempts, available_at, status, created_at, updated_at)
     SELECT 'whd-' || i, 'acct-0', 'wh-0', 'evt-' || i, 'message.delivered', 'msg-' || i, at, '{}', 1, at,
            CASE WHEN i % 10 = 0 THEN 'failed' WHEN i % 10 = 5 THEN 'pending' ELSE 'delivered' END,
            at, at
       FROM generate_series(1, 20000) AS i,
            LATERAL (SELECT $1::timestamptz - (20000 - i) * interval '260 seconds' AS at) AS seeded`,
    [NOW],
  );

  await db.query(`
    INSERT INTO webhook_delivery_attempts (delivery_id, attempt, at, status_code, duration_ms)
    SELECT id, 1, updated_at, 200, 12
      FROM webhook_deliveries`);

  await db.query('ANALYZE');
}

/** The repositories the hot queries go through, on `db`. */
function repositoriesOn(db: pg.Pool): Repositories {
  return {
    messages: new PostgresMessageRepository(db),
    optOuts: new PostgresOptOutRepository(db),
    idempotency: new PostgresIdempotencyStore(db),
    apiKeys: new PostgresApiKeyRepository(db),
    queueStats: new PostgresQueueStats(
      db,
      new FakeClock(),
    ),
    maintenance: new PostgresDatabaseMaintenance(db),
    queue: new PostgresMessageQueue(
      db,
      {
        clock: new FakeClock(NOW),
        timer: new ManualTimer(),
        leaseMs: 30_000,
        pollIntervalMs: 1000,
        failureRetryDelayMs: 5000,
      },
    ),
    deliveries: new PostgresDeliveryUnitOfWork(db),
  };
}

beforeAll(
  async () => {
    scratch = await createScratchDatabase(admin);

    await onOneConnection(async (connection) => {
      await migrate(connection);
      await seed(connection);
    });

    pool = createPool(
      scratch.url,
      1,
    );

    scansBefore = await indexScans();

    await onOneConnection(async (connection) => {
      const statements: Statement[] = [];

      const repositories = repositoriesOn(recording(
        connection,
        (statement) => {
          if (!TRANSACTION_CONTROL.test(statement.text)) {
            statements.push(statement);
          }
        },
      ));

      for (const query of HOT_QUERIES) {
        statements.length = 0;
        await query.run(repositories);

        recorded.set(
          query.name,
          [...statements],
        );
      }
    });

    scansAfter = await indexScans();

    // Planned only now: EXPLAIN without ANALYZE runs nothing, but its planning may probe an index.
    for (const query of HOT_QUERIES) {
      const plans: PlanScans[] = [];

      for (const statement of recorded.get(query.name) ?? []) {
        plans.push(await scansOf(statement));
      }

      scans.set(
        query.name,
        {
          indexes: plans.flatMap((plan) => plan.indexes),
          largeSequentialScans: plans.flatMap((plan) => plan.largeSequentialScans),
        },
      );
    }
  },
  SEED_TIMEOUT_MS,
);

afterAll(async () => {
  await pool.end();

  try {
    await scratch.drop();
  } finally {
    await admin.end();
  }
});

describe('the hot queries, with 100,000 seeded messages', () => {
  it.each(HOT_QUERIES.map((query) => [
    query.name,
    query.expectedIndexes,
  ] as const))(
    '%s scans its index and reads no large relation sequentially',
    (
      name,
      expectedIndexes,
    ) => {
      expect(recorded.get(name)?.length).toBeGreaterThan(0);

      const plan = scans.get(name);

      expect(plan?.indexes).toEqual(expect.arrayContaining([...expectedIndexes]));
      expect(plan?.largeSequentialScans).toEqual([]);
    },
  );
});

describe('the indexes of the tables the hot queries read', () => {
  it('are each scanned by a hot query, or carry a comment that says why they stay', async () => {
    const usedByPlans = new Set([...scans.values()].flatMap((plan) => plan.indexes));

    const { rows } = await pool.query<{
      index: string;
      comment: string | null;
    }>(
      `SELECT entry.indexrelid::regclass::text AS index,
              obj_description(entry.indexrelid, 'pg_class') AS comment
         FROM pg_index entry
         JOIN pg_class relation ON relation.oid = entry.indrelid
        WHERE relation.relname = ANY ($1::text[])
          AND relation.relnamespace = 'public'::regnamespace`,
      [REVIEWED_TABLES],
    );

    const unexplained = rows
      .filter((row) => !usedByPlans.has(row.index))
      .filter((row) => row.comment === null)
      .map((row) => row.index);

    expect(rows.length).toBeGreaterThan(0);
    expect(unexplained).toEqual([]);
  });

  it('show, in pg_stat_user_indexes, a scan of every index the plans name, made by the run', () => {
    const usedByPlans = [...new Set([...scans.values()].flatMap((plan) => plan.indexes))];
    const notScanned = usedByPlans.filter((index) => (scansAfter.get(index) ?? 0) <= (scansBefore.get(index) ?? 0));

    expect(notScanned).toEqual([]);
  });
});
