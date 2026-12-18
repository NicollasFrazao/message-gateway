# 0011. Monthly partitions and retention by dropping partitions

- Status: accepted
- Date: 2026-12-08
- Updated: 2026-12-09, retention, idempotency key expiry and the scheduling in the worker (#53)
- Updated: 2026-12-09, the indexes of the hot queries (#54), the pool sizes and PgBouncer (#55), and
  the tests that prove each criterion of #10 (#56)
- Updated: 2026-12-18, the retention of delivered webhook deliveries (#58)

## Context

Every submission writes a `messages` row and at least two `message_events` rows, and neither table
is ever trimmed: messages are kept for reading back, and the events are append-only by design
([ADR 0004](0004-delivery-state-machine-with-recorded-events.md)). Both grow without bound, and
their oldest rows are the ones nobody reads. Removing them with `DELETE` touches every row, leaves
dead tuples for `VACUUM`, bloats the indexes, and is refused outright on `message_events` by its
append-only trigger. The primary keys of both tables already carry the creation time of the message
(`005_messages.sql`) so that they could be partitioned by it without changing the keys (#10).

## Options

1. **Range partitions by month on the message's creation time, in UTC, with a `DEFAULT` partition;
   retention drops whole months.**
2. **One table, with a batched `DELETE` job** by age.
3. **Partitions by day or by week.**
4. **An extension** (`pg_partman`, TimescaleDB) that manages the partitions.

## Decision

Option 1, in `007_partition_messages_by_month.sql`.

```
messages        PARTITION BY RANGE (created_at)          messages_YYYY_MM, messages_default
message_events  PARTITION BY RANGE (message_created_at)  message_events_YYYY_MM, message_events_default
bounds          [first day of the month 00:00 UTC, first day of the next month 00:00 UTC)
ahead           the current month and the three after it, by `npm run maintenance`
retention       MESSAGE_RETENTION_MONTHS (6) most recent months kept; older ones DETACHed and DROPped, events first; no DELETE
schedule        the worker, hourly, one instance at a time (pg_try_advisory_xact_lock); `npm run maintenance` once
```

- **Both tables on the message's time.** An event's partition key is `message_created_at`, not its
  own `at`, so a message and its whole history live in partitions of the same month, and one month
  is dropped from both tables together. The foreign key from `message_events` to `messages` and the
  primary keys need no change.
- **A month, in UTC.** A month keeps the partition count small (twelve a year per table) while a
  partition stays small enough to drop without thinking about it; days or weeks (option 3) multiply
  the partitions the planner has to consider for every listing that is not narrowed by time. UTC
  makes the bounds the same whatever the server's or the session's time zone.
- **A `DEFAULT` partition as the safety net.** An insert never fails for lack of a partition: a row
  whose month has no partition, such as a far-future `created_at`, lands in the default one. A
  maintenance run that missed a month degrades to a slower table, not to failed submissions.
- **`ensure_monthly_partition(parent regclass, month date)`**, a SQL function in the migration,
  creates the partition of one month and answers `created`, `exists` (nothing done) or `blocked`.
  Its DDL is built with `format('%I')` for names and `%L` for bounds. A month whose range already has
  rows in the default partition is `blocked`: PostgreSQL would refuse the partition, so the function
  raises a `WARNING`, changes nothing and lets the caller report it. A transaction-scoped advisory
  lock keeps two concurrent runs from racing on the same partition.
- **`npm run maintenance`** (`src/maintenance.ts`) runs the `runMaintenance` use case through the
  `DatabaseMaintenance` port: the current month and the three after it, one statement per table and
  month. It is idempotent and exits 0 when a month is blocked, after printing it on stderr, so a cron
  job can run it daily and an alert can watch for the `blocked` line.
- **The migration rebuilds the tables** (PostgreSQL cannot partition a table in place): the old
  tables are renamed with their constraints and indexes, the partitioned parents take the original
  names and definitions, the partitions from the oldest month present through the current month + 3
  are created, the rows are copied with explicit column lists, a `DO` block raises if the counts
  differ, and only then are the old tables dropped and the `outbox` foreign key recreated against the
  new `messages`. It is one transaction and holds `ACCESS EXCLUSIVE` locks for the copy, which is
  acceptable on the data sizes of this phase.
- **Retention** keeps the `MESSAGE_RETENTION_MONTHS` most recent UTC months (default 6), the current
  one included, and goes through the older monthly partitions oldest month first. A month with an
  `outbox` row is skipped whole (`referenced`): its message has not been delivered, and dropping it
  would take the work with it. Otherwise the `message_events` partition, then the `messages` one, is
  detached and dropped, **each in its own short transaction under a `lock_timeout`** (5 s): a
  `DETACH` takes an `ACCESS EXCLUSIVE` lock on the parent, and every query on the table queues behind
  one that waits, so a drop that cannot have its lock at once gives up (`locked`) and the next run
  tries again. A `DETACH` that still finds referencing rows (`23503`, such as events that landed in
  `message_events_default`) is `referenced` too. A skipped month is reported and logged at `warn`,
  never a failed run. Only partitions named `<table>_YYYY_MM` with a range bound are considered, so
  **a default partition is never dropped**.
- **Idempotency keys expire after 24 hours**, deleted in batches
  (`DELETE ... WHERE ctid IN (SELECT ctid ... ORDER BY created_at LIMIT n)`, looped until a batch
  comes back short) through `idempotency_keys_created_at`. The table is not partitioned (below), so
  this is the one deletion by age; batches keep each statement, and the locks and WAL it holds,
  small. 24 hours is long past any client's retry window, and a retry after it runs as new.
- **One maintenance run at a time**, wherever it is started from: a run takes
  `pg_try_advisory_xact_lock` in a transaction it keeps open on a connection of its own while the work
  runs on others, and an instance that does not get it skips at once instead of waiting. The lock is
  transaction-scoped rather than a session `pg_advisory_lock` so it is released with the transaction
  even when the process dies, and so it stays on one server connection behind PgBouncer in
  transaction mode, which would hand a session lock's connection to another client. The worker runs
  maintenance at startup and every hour; `npm run maintenance` takes the same lock, so an operator
  can run it by hand next to the workers.
- **No extension** (option 4): the function is thirty lines of PL/pgSQL, and the managed PostgreSQL
  offerings do not all ship `pg_partman`.

- **The hot queries stay on index scans across the partitions.** With 100,000 messages over six
  months, every hot query plans a scan of its index and no full scan of a relation of 1,000 rows or
  more. `009_hot_query_indexes.sql` adds `messages_account_batch_created` for the listing by batch,
  drops `api_keys_account_id`, which no query read, and comments every index that stays without a hot
  query using it. The plan of each query is in the
  [database specialist](../../agents/database-specialist.md) playbook, "Hot queries and their indexes".
- **Each process has a pool of a known size, behind PgBouncer in transaction mode.**
  `API_DATABASE_POOL_SIZE` (10) and `WORKER_DATABASE_POOL_SIZE` (3, at least 2: maintenance holds its
  lock on one connection and works on another) keep the sum of the pools within PgBouncer's
  `default_pool_size`, and that within PostgreSQL's `max_connections`
  ([architecture.md](../architecture.md), "Connection budget and PgBouncer"). Nothing on the pooled
  path keeps session state, which is why the locks above are transaction-scoped; `npm run migrate`,
  whose lock spans several transactions, connects directly (`MIGRATION_DATABASE_URL`).

### What stays unpartitioned, and why

| Table | Why it is not partitioned |
| --- | --- |
| `opt_outs` | State, not a log: a row lives until the recipient opts back in, whatever its age, so there is no month to drop. Its `UNIQUE (account_id, channel, recipient)` could not be enforced across partitions of `created_at`, since a unique key on a partitioned table must contain the partition key. `008_opt_outs_primary_key.sql` returns its primary key to `(id)`. |
| `accounts`, `api_keys` | Small state tables, read by id. |
| `outbox` | A queue: a row lives from submission until the drain finishes the message, so the table stays as small as the backlog. Its rows go away one by one, the very pattern partition drops do not serve. |
| `idempotency_keys` | Its rows expire by age **one by one**, after 24 hours, in batches (`idempotency_keys_created_at`), and its primary key (`account_id`, `namespace`, `key`) must stay unique across all time ranges, which a partition by time cannot enforce. |
| `webhooks` | State, not a log: a webhook lives until it is deleted, and a deleted one is kept, soft-deleted, as the target its deliveries reference. Never partitioned, never dropped, never trimmed by age. |
| `webhook_deliveries`, `webhook_delivery_attempts` | Only the **delivered** deliveries age out, 30 days after they were delivered; pending ones are still owed, failed ones may be retried by hand, and cancelled ones record why they were not sent, so those are kept whatever their age. A month holds a mix of all four, so there is no month to drop whole: maintenance deletes the delivered rows one by one, in batches of 1000, oldest `updated_at` first through the partial `webhook_deliveries_delivered_updated_at` (`020`), each batch's attempts in the same statement. |
| `message_batches` | Partition-ready (its key holds `created_at`), but left for later: see TD-12 in [tech-debt.md](../tech-debt.md). |

## Consequences

- Retention removes a month without touching its rows one by one: `message_events_YYYY_MM` is
  detached and dropped first, then `messages_YYYY_MM`. No dead tuples, no trigger in the way. A
  `messages` partition cannot be dropped while attached, since the foreign keys of `message_events`
  and `outbox` depend on it; the `DETACH` checks that no row of either still references it, so a
  month with `outbox` rows left is kept until the drain has removed them, which is the order that is
  wanted anyway. Since #66 the worker drains the outbox, so a month is dropped once its messages
  are sent or given up and their rows acknowledged.
- Opt-outs are never touched by retention, whatever their age: they are not partitioned.
- A duplicate key is reported by the index of the partition (`messages_2026_12_pkey`), not by the
  parent's `messages_pkey`; code and tests that read the constraint name of a key violation must
  accept either.
- A listing not narrowed by time scans every partition's index; with one partition a month that is a
  few dozen index probes. Narrowing by `created_from` / `created_to` prunes the rest.
- Rows that land in a default partition stay there: no job moves them (TD-13 in
  [tech-debt.md](../tech-debt.md)), and their month is reported `blocked` by every maintenance run
  until an operator moves them, creates the partition, and moves them back.
- Maintenance has to run at least once in the three months a run prepares, or new rows go to the
  default partition. The worker runs it every hour, so a deployment with at least one worker needs
  nothing else; one without workers needs `npm run maintenance` from a cron job.
- The maintenance lock holds a transaction open for the length of a run, so
  `idle_in_transaction_session_timeout`, if set, must be longer than a run.

## How it is proven

Each criterion of #10 has a named test:

| Criterion | Test |
| --- | --- |
| `npm run gate` passes with coverage of at least 80% | `test/unit/coverage-gate.test.ts`, "the coverage gate": the gate runs `test:coverage`, whose thresholds are 80% on all four metrics over `src/`; the `test` CI job runs it |
| The conversion migration runs on a seeded database without losing a row | `test/integration/schema-partitions.test.ts`, "007_partition_messages_by_month.sql › keeps every row of messages, message_events and outbox, in the partition of its month" (count and checksum per table) |
| Months past retention are dropped whole, events first, without a `DELETE`; recent months, months ahead, default partitions and opt-outs stay | `test/integration/maintenance-retention.test.ts`, "retention by dropping monthly partitions" |
| A month with undelivered work is never dropped | the same file, "skips and reports a month with a pending outbox row, and drops the others" |
| A month is dropped once the drain has removed its outbox rows | the same file, "drops a month once the drain has delivered its messages and removed their outbox rows" (the drain is `PostgresMessageQueue` with `deliverMessage`, as `src/worker.ts` runs it) |
| Idempotency keys expire after 24 hours, in batches | the same file, "idempotency key expiry" |
| Delivered webhook deliveries older than 30 days are deleted, with their attempts, in batches; newer ones, and pending, failed or cancelled ones of any age, stay | the same file, "delivered webhook delivery cleanup" |
| One maintenance run at a time | the same file, "one maintenance run at a time" |
| The months ahead are created, and a missed month degrades to the default partition | `test/integration/schema-partitions.test.ts`, "npm run maintenance" and "stores a row whose month has no partition in the default partition" |
| The hot queries stay on index scans with 100,000 seeded messages | `test/integration/hot-query-plans.test.ts`, "the hot queries, with 100,000 seeded messages" and "the indexes of the tables the hot queries read" |
| The cleanup of delivered webhook deliveries plans an index scan | the same file, "maintenance: delete delivered webhook deliveries", over 20,000 seeded deliveries with their attempts |
| The pools fit the connection budget, and nothing on the pooled path keeps session state | `test/unit/config.test.ts` (pool sizes), `test/unit/infrastructure/session-state.test.ts`, and `test/integration/pgbouncer.test.ts` where `PGBOUNCER_URL` is set (TD-14) |

The criteria that depended on webhooks (TD-16) were closed by #58, and those of the worker drain
(TD-15) by #66.
