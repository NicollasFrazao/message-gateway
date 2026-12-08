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
  equal to its `btrim`), `created_at`. Primary key (`id`, `created_at`); unique
  (`account_id`, `channel`, `recipient`), which `insertOrGet` relies on through
  `ON CONFLICT ... DO NOTHING`; index (`account_id`, `channel`, `created_at`, `id`) for listing.

- `messages` (`005_messages.sql`): `id` (1 to 128), `account_id` → `accounts`, `batch_id` (nullable,
  1 to 128, deliberately no foreign key), `channel`, `recipient` (as in `opt_outs`), `content` and
  `metadata` (jsonb, `jsonb_typeof = 'object'`), `status` in the seven `MessageStatus` values,
  `attempts` ≥ 0, `last_provider`, `scheduled_at`, `created_at`. Primary key (`id`, `created_at`);
  index (`account_id`, `created_at DESC`, `id DESC`) for listing an account's messages newest first.
- `message_events`: (`message_id`, `message_created_at`) → `messages(id, created_at)`, `seq` ≥ 1,
  `type` (a status), `at`, `attempt` (null or ≥ 1), `provider`, `reason`. Primary key
  (`message_id`, `message_created_at`, `seq`). **Append-only**: the `message_events_append_only`
  trigger raises `restrict_violation` (23001) on any `UPDATE` or `DELETE`; history is only added to.
- `outbox`: primary key and foreign key (`message_id`, `message_created_at`), `partition_key` (the
  account id, 1 to 128), `available_at` (indexed; the schedule or the submission time), `attempts` ≥ 0.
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

`accounts` and `api_keys` are small and keep a plain primary key; the large tables (opt-outs,
messages, events, outbox, batches) carry `created_at` (the message's, in events and outbox) in theirs for
partitioning. The outbox design is in [ADR 0002](../docs/adr/0002-transactional-outbox-in-postgresql.md);
the idempotency design in [ADR 0005](../docs/adr/0005-idempotency-stored-with-the-response.md).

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
- Queue reads claim with `SELECT ... FOR UPDATE SKIP LOCKED` in a short transaction, so workers
  never block one another and never claim the same record twice.
- The pool (`createPool`) fails a checkout after 5 seconds; long work does not hold a connection.

## Verifying a change

`npm run test:integration` recreates `<database>_test` from the migrations, so a broken migration
fails at global setup. `migrate.test.ts` covers the runner itself: order, idempotence, concurrency,
rollback of a failing file and the name rule.
