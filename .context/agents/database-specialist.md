---
type: agent
name: Database Specialist
description: Schema changes, constraints, migrations and the outbox queries on PostgreSQL 16
agentType: database-specialist
phases: [P, E, V]
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Database specialist

## The schema today

- `schema_migrations` (`name` primary key, `applied_at`), created by `migrations/001_init.sql`.
- `accounts` (`002_accounts.sql`): `id` text primary key (1 to 128 characters, the domain's
  `IDENTIFIER_MAX_LENGTH`), `name` (1 to 200 after `btrim`), `rate_limit_per_sec` > 0,
  `burst` ≥ `rate_limit_per_sec`, `created_at`.
- `api_keys` (`003_api_keys.sql`): `id` text primary key, `account_id` → `accounts` (its index
  dropped by `009_hot_query_indexes.sql`: nothing reads keys by account),
  `key_hash` bytea, unique, exactly 32 bytes, `key_prefix`, `created_at`, `revoked_at` ≥ `created_at`.
- `opt_outs` (`004_opt_outs.sql`): `id` text (1 to 128 characters), `account_id` → `accounts`,
  `channel` in (`email`, `sms`, `push`), `recipient` normalised by the domain (1 to 4096 characters,
  equal to its `btrim`), `created_at`. Primary key (`id`) since `008_opt_outs_primary_key.sql` (it
  was (`id`, `created_at`)); unique
  (`account_id`, `channel`, `recipient`), which `insertOrGet` relies on through
  `ON CONFLICT ... DO NOTHING`; index (`account_id`, `channel`, `created_at`, `id`) for listing.

- `messages` (`005_messages.sql`): `id` (1 to 128), `account_id` → `accounts`, `batch_id` (nullable,
  1 to 128, deliberately no foreign key), `channel`, `recipient` (as in `opt_outs`), `content` and
  `metadata` (jsonb, `jsonb_typeof = 'object'`), `status` in the seven `MessageStatus` values,
  `attempts` ≥ 0, `last_provider`, `scheduled_at`, `created_at`. Primary key (`id`, `created_at`);
  index (`account_id`, `created_at DESC`, `id DESC`) for listing an account's messages newest first,
  and, since `009_hot_query_indexes.sql`, `messages_account_batch_created` (`account_id`, `batch_id`,
  `created_at DESC`, `id DESC`) `WHERE batch_id IS NOT NULL` for listing a batch's messages.
  **Partitioned by month** on `created_at` since `007_partition_messages_by_month.sql` (see
  [Partitions](#partitions)).
- `message_events`: (`message_id`, `message_created_at`) → `messages(id, created_at)`, `seq` ≥ 1,
  `type` (a status), `at`, `attempt` (null or ≥ 1), `provider`, `reason`. Primary key
  (`message_id`, `message_created_at`, `seq`). **Append-only**: the `message_events_append_only`
  trigger raises `restrict_violation` (23001) on any `UPDATE` or `DELETE`; history is only added to.
  **Partitioned by month** on `message_created_at` since 007, so an event shares its message's month.
- `outbox`: primary key and foreign key (`message_id`, `message_created_at`), `partition_key` (the
  account id, 1 to 128), `available_at` (indexed; the schedule or the submission time), `attempts` ≥ 0
  (the deliveries tried). Since `010_outbox_claims.sql`, `locked_until` (the lease) and `claim_token`
  (uuid, the fencing token), both set or both null (`outbox_claim_complete`); see [Locking](#locking).
  One row per queued message; a rejected message has none.
- `idempotency_keys`: primary key (`account_id`, `namespace`, `key`) since `006_message_batches.sql`,
  `account_id` → `accounts`, `namespace` (`message` or `batch`, default `message`), `key` 1 to 255,
  `resource_id` (the message or batch the key created; nullable, 1 to 128), `fingerprint`,
  `response_status` 100 to 599, `response_headers` (jsonb object), `response_body` (text, never
  re-encoded, so a replay is byte for byte), `created_at` (indexed, for expiry).
- `message_batches` (`006_message_batches.sql`): `id` (1 to 128), `account_id` → `accounts`,
  `item_count` 1 to 1000, `accepted_count`, `replayed_count`, `rejected_count`, `invalid_count` (each
  ≥ 0; `message_batches_counts_sum` makes them add up to `item_count`), `results` (jsonb array of
  `item_count` entries, `message_batches_one_result_per_item`, guarded by a `CASE` so a non-array
  fails the CHECK instead of raising), `created_at`. Primary key (`id`, `created_at`); index
  (`account_id`, `created_at`, `id`). `MessageBatch.create` repeats the item-count rule and derives
  the counts. A batch writes each table with **one** `INSERT ... SELECT FROM unnest(...)`; keep it
  so when adding a column (an array parameter per column, cast to its type).

`accounts` and `api_keys` are small and keep a plain primary key. `messages` and `message_events`
are partitioned by month. `outbox` and `message_batches` still carry the (message's) `created_at` in
their primary key but are not partitioned (the outbox is a queue; `message_batches` is TD-12), and
`opt_outs` and `idempotency_keys` are state that expires row by row, so they stay plain
([ADR 0011](../docs/adr/0011-monthly-partitions-and-retention-by-dropping-partitions.md)). The outbox design is in [ADR 0002](../docs/adr/0002-transactional-outbox-in-postgresql.md);
the idempotency design in [ADR 0005](../docs/adr/0005-idempotency-stored-with-the-response.md).

## Partitions

- One partition per UTC month, `<table>_YYYY_MM` with bounds `[YYYY-MM-01 00:00+00, next month)`,
  and `<table>_default` for a row whose month has none. Constraints, indexes and the append-only
  trigger are declared **on the parent**, never on a partition, so new partitions inherit them.
- `ensure_monthly_partition(parent regclass, month date) RETURNS text` creates a month's partition
  and answers `created`, `exists` or `blocked`. `blocked` means the default partition holds rows of
  that month; the function changes nothing, raises a `WARNING`, and does not fail. Its DDL is built
  with `format('%I')` and `%L` only.
- Maintenance (`runMaintenance`, through `PostgresDatabaseMaintenance` behind the
  `DatabaseMaintenance` port), run hourly by the worker and once by `npm run maintenance`, keeps the
  current month + 3 ahead, drops the months past `MESSAGE_RETENTION_MONTHS` and expires idempotency
  keys. A new table partitioned by month is added to
  `MONTHLY_PARTITIONED_TABLES` in `src/infrastructure/postgres-database-maintenance.ts`, parents first.
- A key violation names the partition's index (`messages_2026_12_pkey`); a test matches the pattern,
  not `messages_pkey`.
- A unique key on a partitioned table must contain the partition key. A uniqueness rule that does not
  (like `opt_outs`' (`account_id`, `channel`, `recipient`)) means the table stays unpartitioned.
- Retention (`dropMonthlyPartitionsBefore`) keeps the `MESSAGE_RETENTION_MONTHS` most recent UTC
  months, the current one included (default 6). For each older month, oldest first:
  1. a month with `outbox` rows (by `message_created_at`) is `referenced` and kept whole;
  2. `message_events_YYYY_MM`, then `messages_YYYY_MM`, each in its own transaction:
     `set_config('lock_timeout', '5000ms', true)`, `ALTER TABLE <parent> DETACH PARTITION <child>`,
     `DROP TABLE <child>`. Names come from the catalog as `regclass::text`, never from input;
  3. `23503` from the `DETACH` (rows elsewhere still reference the partition, such as events in
     `message_events_default`) is `referenced`, `55P03` (the lock timeout) is `locked`, and either
     keeps the rest of the month for the next run; any other error fails the run.
  An attached `messages` partition cannot be dropped, because the foreign keys of `message_events`
  and `outbox` depend on it. Only partitions named `<table>_YYYY_MM` with a range bound are
  considered, so a default partition is never dropped. Never a `DELETE` by age on these tables (the
  trigger refuses it on events anyway). Rows in a default partition are not moved by anything yet
  (TD-13).
- Idempotency keys older than 24 hours go in batches (`expireIdempotencyKeys`):
  `DELETE FROM idempotency_keys WHERE ctid IN (SELECT ctid ... WHERE created_at < $1 ORDER BY
  created_at LIMIT $2)`, autocommitted, looped until a batch deletes fewer than its size (1000 by
  default, the constructor's `idempotencyExpiryBatchSize`). The inner select walks
  `idempotency_keys_created_at`.
- Webhook deliveries delivered more than 30 days ago go in batches with their attempts
  (`deleteDeliveredWebhookDeliveries`): one statement, a CTE `doomed` selecting the oldest delivered
  ids (`status = 'delivered' AND updated_at < $1 ORDER BY updated_at LIMIT $2`, through the partial
  `webhook_deliveries_delivered_updated_at`), a sibling CTE deleting their `webhook_delivery_attempts`,
  then the deliveries; both deletes take the ids as `= ANY (ARRAY(SELECT id FROM doomed))`, since an
  `IN` subquery plans a hash join over a sequential scan of each table. Looped until a batch deletes
  fewer than its size (1000 by default, the constructor's `webhookDeliveryCleanupBatchSize`). Pending,
  failed and cancelled deliveries are never deleted by age, and `webhooks` never is.
- One run at a time: `runExclusively` opens a transaction on a connection of its own, takes
  `pg_try_advisory_xact_lock(hashtextextended('message-gateway:maintenance', 0))`, runs the work on
  other connections of the pool, and commits. `false` means another instance runs: skip, do not wait.
  Never a session-level `pg_advisory_lock` here: PgBouncer in transaction mode would hand the session
  to another client. The pool needs at least two connections.
- To partition another table: a migration that renames the old table with its constraints and
  indexes, creates the partitioned parent with the same definitions and a default partition, calls
  `ensure_monthly_partition` from the oldest month present through the current month + 3, copies with
  explicit column lists, compares the counts in a `DO` block that raises, then drops the old table and
  recreates the foreign keys that pointed at it (`007_partition_messages_by_month.sql` is the model).

## Hot queries and their indexes

`test/integration/hot-query-plans.test.ts` seeds a scratch database with `INSERT … SELECT
generate_series` (100,000 messages over six months, half of them in one large account, three events
each, 5,000 outbox rows of which 200 are due, 20,000 opt-outs, 50,000 idempotency keys over 41 hours,
200 accounts with two API keys each, 20,000 webhook deliveries over 60 days with one attempt each),
runs `ANALYZE`, runs each hot query once through its repository
(a proxy records the exact statement and parameters), and asserts on `EXPLAIN (FORMAT JSON)` of each.
The result, on PostgreSQL 16:

| Hot query | Plan |
| --- | --- |
| `FIND_BY_ID` (`findById`) | an Index Scan on each `messages` partition's `*_pkey`, then the events through `message_events_pkey` |
| `LIST_EVENTS` (`listEvents`), with and without `after` | the same message lookup, then an Index Scan on `message_events_pkey` per partition |
| `LIST` (`list`): no filter, `status` + `channel`, a period, a cursor, `channel` + cursor | `messages_account_created`, already in the list's order, so `LIMIT` stops early; the filters are applied to the rows read |
| `LIST` with `batch_id` | `messages_account_batch_created` (added by 009: before it, the large account's partitions were read whole) |
| opt-out check (`isOptedOut`, `findOptedOut`) | the unique index `opt_outs_account_id_channel_recipient_key` |
| idempotency lookup (`find`, `findMany`) | `idempotency_keys_pkey` |
| API key by hash (`findActiveByHash`) | `api_keys_key_hash_key`; `accounts` (200 rows) is hash-joined by a sequential scan, the cheaper plan for a table of a few pages, which turns into `accounts_pkey` as it grows |
| `PostgresQueueStats` | `outbox_available_at`, over the due rows only |
| the drain's claim (`PostgresMessageQueue.consume`) | `outbox_available_at`, earliest first, stopping at `LIMIT`; the release that ends the test's run finds its row through `outbox_pkey` |
| idempotency expiry (`expireIdempotencyKeys`) | `idempotency_keys_created_at`, in `created_at` order, for the batch the `DELETE` removes |
| delivered webhook delivery cleanup (`deleteDeliveredWebhookDeliveries`) | `webhook_deliveries_delivered_updated_at` for the batch, oldest first; then a Bitmap Index Scan on `webhook_delivery_attempts_pkey` and on `webhook_deliveries_pkey` for the deletes |

- **A lookup by id without `created_at` probes every partition.** `FIND_BY_ID` and `LIST_EVENTS`
  know the message's id but not its month, so nothing prunes `messages`: the plan probes each
  partition's primary-key index (`id` leads it), the default and the months ahead included, about ten
  cheap probes with the default retention. The events are then reached by the message's
  `created_at`, a parameter PostgreSQL prunes on at execution. Adding `created_at` to the id (or a
  global index) would remove the probes; neither is worth it at this partition count.
- With the account's messages few, the planner may answer `LIST_EVENTS` from an Index Only Scan of
  `messages_account_created` instead of the primary key: both are index scans, and the large account
  of the seed is where the choice matters.
- The queue stats rely on the due rows being few. When most of the outbox is due (a deep lag), a
  sequential scan of it is the cheaper plan, and the right one.
- A sequential scan is accepted on a relation under 1,000 estimated rows: the empty default
  partitions and months ahead, `accounts`.
- **Every index of the tables these queries read is scanned by a hot query or carries a `COMMENT ON
  INDEX` saying why it stays**, and the test fails otherwise. The commented ones, from 009:
  `accounts_pkey`, `api_keys_pkey`, `opt_outs_pkey`, `outbox_pkey` (primary keys, read by id outside
  the hot path; `outbox_pkey`'s comment rewritten by 010, now that the drain's verdicts use it) and
  `opt_outs_account_channel_created` (the opt-out list). A new index on these
  tables comes with a hot query that scans it, added to the test, or with its comment.
- The review reads `pg_stat_user_indexes` before and after the run, summing a partitioned index over
  its partitions (`pg_partition_root`). Planning alone can bump `idx_scan` (the planner probes an
  index for the actual minimum or maximum of a range), so "used" is taken from the plans, and the
  statistics confirm the run scanned every index the plans name. Statistics are flushed by
  `pg_stat_force_next_flush()` before the connection closes.

## Locking

Who holds what, and for how long. Every lock below is released by the end of its transaction or
statement, so all of it works through PgBouncer in transaction mode.

| Lock | Taken by | Held for |
| --- | --- | --- |
| `pg_try_advisory_xact_lock` per (account, idempotency key) | the submission transaction | the transaction; a second request with the key gets `false`, a 409, instead of waiting |
| `pg_try_advisory_xact_lock` on the maintenance key | `PostgresDatabaseMaintenance.runExclusively` | a transaction left open on its own connection for the whole run |
| `pg_advisory_lock` (session) | the migration runner | the whole run, on a direct connection (`MIGRATION_DATABASE_URL`), never through PgBouncer |
| `ACCESS EXCLUSIVE` on a partition, under a 5 s `lock_timeout` | the retention's `DETACH` and `DROP` | one transaction per partition; not granted in time is `locked`, kept for the next run |
| row locks of `FOR UPDATE SKIP LOCKED` on `outbox` | the drain's claim | **one statement**: the claim commits as it returns |
| the lease (`locked_until`, `claim_token`) on an `outbox` row | the consumer that claimed it | until its verdict, or until `locked_until` passes |

**The outbox drain** ([ADR 0007](../docs/adr/0007-at-least-once-delivery-with-idempotent-processing.md),
`src/infrastructure/postgres-message-queue.ts`):

- The claim is a single `UPDATE outbox SET locked_until = $lease, claim_token = gen_random_uuid()
  FROM (SELECT ... WHERE available_at <= $now AND (locked_until IS NULL OR locked_until <= $now)
  ORDER BY available_at LIMIT $n FOR UPDATE SKIP LOCKED)`. `SKIP LOCKED` keeps concurrent claims
  from waiting on each other while the statement runs; once it commits, the row locks are gone and
  `locked_until` is what keeps other consumers off the row. Never turn it into a `SELECT ... FOR
  UPDATE` followed by work in the same transaction: that holds a connection and a lock for the whole
  delivery, which the connection budget and PgBouncer do not allow.
- `$now` and `$lease` come from the injected `Clock`, not `now()`, so a test moves a fake clock
  across the lease instead of sleeping.
- Every write after the claim names the row's key **and** its `claim_token`: `ack` deletes,
  `retry_later` sets `available_at`, adds one to `attempts` and clears the claim, `release` clears the
  claim only. A write that finds no row (`rowCount` 0) lost its lease; it is reported, never retried.
  Do not fence by `locked_until > now` instead: the token refuses exactly the writes another claim
  overtook.
- `outbox_claim_complete` keeps the two columns together; a claim that sets one sets the other, and
  clearing a claim clears both.
- No index on `locked_until`: the leased rows are at most the consumers' total concurrency, filtered
  out of the `outbox_available_at` scan.

## The submission transaction

`PostgresSubmissionUnitOfWork` runs it on one pool client, `READ COMMITTED`, in this order:

1. `pg_try_advisory_xact_lock(hashtextextended(length(account) || ':' || account || key, 0))`: a
   non-blocking transaction lock per (account, key); `false` is a 409. The length prefix keeps
   (`ab`, `c`) and (`a`, `bc`) apart.
2. `SELECT` the key: replay or 422 when found.
3. `SELECT EXISTS` on `opt_outs` for the normalised recipient.
4. `INSERT` the message, then its events, then the outbox row (queued only), then the key.

READ COMMITTED matters: the lookup in step 2 runs after the lock is taken, so it sees the key a
request that held the lock before committed. Every repository takes a `Queryable` (the pool or a
transaction's client), so the same classes serve both. Anything written to the outbox goes through
this transaction, never through the pool.

## Rules

- A change is a new file `migrations/NNN_description.sql` (three digits, lower-case words joined by
  `_`), applied by `npm run migrate` in name order, each in its own transaction, under an advisory
  lock, and recorded in `schema_migrations`. Never edit an applied file; the runner refuses any other
  name shape.
- A migration runs inside a transaction, so it must not use statements PostgreSQL refuses there
  (`CREATE INDEX CONCURRENTLY`, `VACUUM`); such a change needs its own runner support first.
- Every invariant gets a database guard (`NOT NULL`, `CHECK`, `UNIQUE`, foreign key) as well as the
  domain rule, and a raw-SQL integration test that tries to break it.
- Every query is parameterized; no SQL built from input.
- Queue reads claim with `FOR UPDATE SKIP LOCKED` inside one `UPDATE` statement that sets a lease
  and a claim token, so workers never block one another and never hold the same record at once; every
  later write on a claimed row is fenced by its `claim_token` (see [Locking](#locking)).
- The pool (`createPool`) fails a checkout after 5 seconds; long work does not hold a connection.
- Every pool has an explicit size, stated by its composition root (`API_DATABASE_POOL_SIZE`,
  `WORKER_DATABASE_POOL_SIZE`, 2 for maintenance, 1 for migrate and `account:create`). A change to a
  size, or a new process that opens a pool, is checked against the connection budget in
  [architecture.md](../docs/architecture.md), "Connection budget and PgBouncer": the client pools
  through PgBouncer must fit `default_pool_size`, and PgBouncer's server pool plus the direct
  connections must fit `max_connections` minus the reserved ones.
- The API and the worker reach PostgreSQL through **PgBouncer in transaction mode**, so nothing on
  `DATABASE_URL` keeps session state: no `SET` (use `SET LOCAL` or `set_config(..., true)` inside a
  transaction), no session advisory lock (use `pg_try_advisory_xact_lock` / `pg_advisory_xact_lock`),
  no `LISTEN`, no prepared statement by name. A lock that must span transactions belongs on a direct
  connection, as the migration runner's `pg_advisory_lock` on `MIGRATION_DATABASE_URL` does.
  `test/unit/infrastructure/session-state.test.ts` fails on these patterns in `src/infrastructure/`.

## Verifying a change

`npm run test:integration` recreates `<database>_test` from the migrations, so a broken migration
fails at global setup. A migration that moves data is tested on a scratch database migrated up to
the file before it, seeded, then migrated the rest of the way, comparing the count and a checksum of
every table it touches (`schema-partitions.test.ts`). `migrate.test.ts` covers the runner itself: order, idempotence, concurrency,
rollback of a failing file and the name rule.

A change on the pooled path (a new transaction, a lock, a setting) also runs
`test/integration/pgbouncer.test.ts` through PgBouncer: `docker compose up -d --wait`, then
`PGBOUNCER_URL=postgres://gateway:gateway@localhost:6432/gateway npm run test:integration`. Without
`PGBOUNCER_URL` that file is skipped, and CI does not set it yet (TD-14).
