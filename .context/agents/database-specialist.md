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
- `api_keys` (`003_api_keys.sql`): `id` text primary key, `account_id` → `accounts` (indexed),
  `key_hash` bytea, unique, exactly 32 bytes, `key_prefix`, `created_at`, `revoked_at` ≥ `created_at`.
- `opt_outs` (`004_opt_outs.sql`): `id` text (1 to 128 characters), `account_id` → `accounts`,
  `channel` in (`email`, `sms`, `push`), `recipient` normalised by the domain (1 to 4096 characters,
  equal to its `btrim`), `created_at`. Primary key `id`; unique
  (`account_id`, `channel`, `recipient`), which `insertOrGet` relies on through
  `ON CONFLICT ... DO NOTHING`; index (`account_id`, `channel`, `created_at`, `id`) for listing.

`accounts`, `api_keys` and `opt_outs` keep a plain primary key and are not partitioned; `opt_outs`
holds at most one row per account, channel and recipient, so it stays bounded, and partitioning it
would cost its unique constraint (PostgreSQL requires every unique constraint on a partitioned table
to include the partition key). The large tables (messages, events, outbox) carry `created_at` in
their primary key for partitioning (#10). The message, outbox and
provider tables arrive with their phases; the outbox design is in [ADR 0002](../docs/adr/0002-transactional-outbox-in-postgresql.md).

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
- Queue reads claim with `SELECT ... FOR UPDATE SKIP LOCKED` in a short transaction, so workers
  never block one another and never claim the same record twice.
- The pool (`createPool`) fails a checkout after 5 seconds; long work does not hold a connection.

## Verifying a change

`npm run test:integration` recreates `<database>_test` from the migrations, so a broken migration
fails at global setup. `migrate.test.ts` covers the runner itself: order, idempotence, concurrency,
rollback of a failing file and the name rule.
