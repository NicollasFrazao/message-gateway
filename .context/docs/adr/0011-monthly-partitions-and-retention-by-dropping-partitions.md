# 0011. Monthly partitions and retention by dropping partitions

- Status: accepted
- Date: 2026-12-08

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
retention       DROP the month's events partition, then DETACH and DROP its messages partition; no DELETE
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
- **No extension** (option 4): the function is thirty lines of PL/pgSQL, and the managed PostgreSQL
  offerings do not all ship `pg_partman`.

### What stays unpartitioned, and why

| Table | Why it is not partitioned |
| --- | --- |
| `opt_outs` | State, not a log: a row lives until the recipient opts back in, whatever its age, so there is no month to drop. Its `UNIQUE (account_id, channel, recipient)` could not be enforced across partitions of `created_at`, since a unique key on a partitioned table must contain the partition key. `008_opt_outs_primary_key.sql` returns its primary key to `(id)`. |
| `accounts`, `api_keys` | Small state tables, read by id. |
| `outbox` | A queue: a row lives from submission until the drain finishes the message, so the table stays as small as the backlog. Its rows go away one by one, the very pattern partition drops do not serve. |
| `idempotency_keys` | Its rows expire by age **one by one** (`idempotency_keys_created_at`), and its primary key (`account_id`, `namespace`, `key`) must stay unique across all time ranges, which a partition by time cannot enforce. |
| `message_batches` | Partition-ready (its key holds `created_at`), but left for later: see TD-12 in [tech-debt.md](../tech-debt.md). |

## Consequences

- Retention removes a month without touching its rows one by one: `DROP TABLE message_events_YYYY_MM`
  first, then `ALTER TABLE messages DETACH PARTITION messages_YYYY_MM` and `DROP TABLE` it. No dead
  tuples, no trigger in the way. A `messages` partition cannot be dropped while attached, since the
  foreign keys of `message_events` and `outbox` depend on it; the `DETACH` checks that no row of
  either still references it, so a month with `outbox` rows left is refused until the drain has
  removed them, which is the order that is wanted anyway.
- A duplicate key is reported by the index of the partition (`messages_2026_12_pkey`), not by the
  parent's `messages_pkey`; code and tests that read the constraint name of a key violation must
  accept either.
- A listing not narrowed by time scans every partition's index; with one partition a month that is a
  few dozen index probes. Narrowing by `created_from` / `created_to` prunes the rest.
- Rows that land in a default partition stay there: no job moves them (TD-13 in
  [tech-debt.md](../tech-debt.md)), and their month is reported `blocked` by every maintenance run
  until an operator moves them, creates the partition, and moves them back.
- `npm run maintenance` has to run at least once in the three months a run prepares, or new rows go
  to the default partition. Nothing schedules it yet; a cron job (or the worker, later) must.
