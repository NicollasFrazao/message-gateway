# 0012. PostgreSQL through `pg` and plain SQL, without an ORM

- Status: accepted
- Date: 2026-12-09

## Context

The gateway keeps everything that must survive a crash in PostgreSQL: accounts, API keys, messages
and their events, the outbox, idempotency keys and opt-outs. It reaches the database through `pg`,
with SQL written by hand in the repositories of `src/infrastructure/`, and changes the schema
through numbered SQL files in `migrations/`. Until now only the stack line of
[`project-overview.md`](../project-overview.md) said so ("no ORM"), and nothing said why, although
an ORM or a query builder is the default a reader of a TypeScript service expects.

The schema leans on features of PostgreSQL itself, not on a portable subset of SQL: tables
partitioned by month ([ADR 0011](0011-monthly-partitions-and-retention-by-dropping-partitions.md)),
advisory locks, row locks skipped by concurrent consumers
([ADR 0007](0007-at-least-once-delivery-with-idempotent-processing.md)), multi-row writes through
`unnest`, and query plans proven against their indexes.

## Options

1. **`pg` with SQL in the repositories of `src/infrastructure/`**, with the type of each row declared
   at the query that reads it (`pool.query<AccountRow>(...)`).
2. **A type-safe query builder: Kysely**, with the row types generated from the schema.
3. **An ORM: Prisma, TypeORM, Drizzle or MikroORM**, with its own schema definition and migration
   tool.

## Decision

Option 1. Each reason points to code that exists:

- **Partitions.** `messages` and `message_events` are partitioned by month in
  `migrations/007_partition_messages_by_month.sql`, whose `ensure_monthly_partition` function creates
  a partition under `pg_advisory_xact_lock`, and `src/infrastructure/postgres-database-maintenance.ts`
  calls it ahead of each month and drops old months with `ALTER TABLE … DETACH PARTITION`, under
  `pg_try_advisory_xact_lock` so one instance runs at a time. The migration tools of the ORMs do not
  model partitions: the partitioned tables would live outside the ORM's schema anyway.
- **One `INSERT` per table, not one per message.** A batch is written with one statement per table
  (#43): `INSERT … SELECT … FROM unnest($1::text[], …)` in
  `src/infrastructure/postgres-message-repository.ts` and `postgres-idempotency-store.ts`, each column
  sent as an array.
- **`FOR UPDATE SKIP LOCKED`.** The outbox is claimed with it (#64), in
  `src/infrastructure/postgres-message-queue.ts`, so concurrent workers never wait on each other's
  rows.
- **Plans proven for the SQL as written.** `test/integration/hot-query-plans.test.ts` runs each hot
  query through its repository and checks the `EXPLAIN` of the statement it sends against the
  expected index (#54). That proof holds for the SQL in the repository; SQL an ORM generates can
  change with a version of the ORM, and the proof would no longer be about the code that ships.
- **Nothing for an ORM to map.** SQL lives only behind the application's ports, in
  `src/infrastructure/`, and dependency-cruiser keeps `pg` there (`pg-only-in-infrastructure`, next
  to `redis-only-in-infrastructure`). The domain has no entities mapped to tables: a repository reads
  rows and builds domain values, and writes them back in statements of its own. An ORM's mapping,
  identity map and change tracking would add a layer with nothing to do.

**Why not option 2 now.** Kysely keeps queries shaped like SQL, accepts raw fragments for what it does
not model (partitions, `SKIP LOCKED`, `unnest`), and would type the rows from the schema instead of
by hand. Moving to it would rewrite every repository without changing any behaviour. It is the path
to take if the hand-written row types start to hurt: a column renamed and missed, or the row types
drifting from the migrations often enough that the integration tests are the first to notice too
late.

**Why not option 3.** Besides the partitions, an ORM owns the schema through its own migration tool
and generates the SQL that runs, which is exactly what the reasons above need to keep in hand.

## Consequences

- Row types are declared by hand at each query (`pool.query<AccountRow>(...)`) and are not checked
  against the schema by the compiler. A renamed or retyped column is caught by the integration tests
  against PostgreSQL, which run on every pull request (`repositories.postgres.test.ts` and the
  contract suites), and by the schema tests (`schema-*.test.ts`) that hit each constraint with raw
  SQL.
- Mapping a row to a domain object is code to write and to test, in each repository.
- The schema changes only through numbered SQL migrations (`migrations/NNN_description.sql`, applied
  in name order by `npm run migrate`), reviewed as SQL.
- `pg` stays an adapter detail: importing it outside `src/infrastructure/` fails
  `npm run check:architecture`.
