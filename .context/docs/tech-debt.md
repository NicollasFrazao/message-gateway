---
type: doc
name: tech-debt
description: Known gaps, with the reason each is still open
category: debt
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Technical debt

Known gaps, each a decision with a reason. When one is picked up, it becomes an issue and its number
goes here.

| Id | Gap | Why it is open | What closes it |
| --- | --- | --- | --- |
| ~~TD-01~~ | ~~No client authentication~~ | Closed by #29: an API key per account, checked by an `onRequest` hook on `/v1/` | — |
| TD-02 | Providers are simulated | Accepted in ADR 0003 | A real adapter behind the same provider port |
| TD-03 | The queue is a PostgreSQL table | Accepted in ADR 0002 | A broker fed by the outbox, if throughput ever needs it |
| TD-04 | Runs from source with `tsx`, no build or image | Out of scope for a portfolio service | `tsc` build to `dist/` and a container image |
| TD-05 | The worker only checks the database and runs maintenance; it drains nothing yet | Since #38, every queued submission writes an `outbox` row, so rows accumulate (nothing is sent) until the drain lands in a later phase (umbrella issue #1). Since #53, retention keeps every month that still has one (`referenced`), so a month with a queued message is never dropped either. Since #46, that means the backpressure trips: once the oldest queued work is older than `MAX_QUEUE_LAG_SECONDS` (default 60), every `POST` under `/v1/` answers 503 `queue_lagging` | The outbox phase wires the drain loop into `src/worker.ts`. Since #64 the loop exists (`PostgresMessageQueue`, claiming due rows by `available_at` with `FOR UPDATE SKIP LOCKED` under leases, ADR 0007); the delivery sub-issue of #5 wires it |
| TD-06 | The worker logs with `console`, not with the API's structured logger | One logger dependency (Fastify's) for now | A shared logger once the worker has real work |
| TD-07 | Dependabot ignores TypeScript majors | typescript-eslint does not support TypeScript 7 yet | Remove the `typescript` ignore rule in `.github/dependabot.yml` once typescript-eslint supports 7.x |
| TD-08 | `lint:openapi` runs in `npm run gate` but is not a CI job yet | The change that added it (#29) was made by the delivery agent, which may not edit `.github/workflows/` | A maintainer adds an `openapi` job running `npm run lint:openapi` to `ci.yml` and makes it a required check |
| TD-09 | `account:create` writes the account and its first key in two statements, not one transaction | The first transaction port, `SubmissionUnitOfWork` (#38), is scoped to submissions on purpose (architecture.md, "Transactions"); a failure between the two writes leaves an account without a key, which is harmless and visible | An account unit of work port with the same pattern, used by `createAccount` |
| TD-10 | API keys can be revoked only in SQL (`UPDATE api_keys SET revoked_at = now() WHERE id = ...`) | No key-management route is in the plan yet | A key-management route or script |
| TD-11 | The `Metrics` counters (`rate_limiter_unavailable`) are kept in each API process and exposed nowhere | #45 needed the seam, an `increment(name)` port with the in-process `InProcessMetrics` adapter, before choosing an exporter; until then the `warn` log line that comes with each count is what an operator sees | A metrics endpoint or exporter (such as Prometheus) that reads the counters, aggregated across replicas |
| TD-12 | `message_batches` is not partitioned | #52 partitioned only `messages` and `message_events`, the tables that grow with every submission ([ADR 0011](adr/0011-monthly-partitions-and-retention-by-dropping-partitions.md)); a batch row is written once per batch request, so the table grows far slower. Its primary key already holds `created_at` | A migration that partitions it by month the way `007_partition_messages_by_month.sql` does, and `message_batches` added to the tables `PostgresDatabaseMaintenance` prepares |
| TD-13 | Rows in a `DEFAULT` partition are never moved to their month | The default partitions are a safety net for a missed maintenance run or a far-future `created_at` ([ADR 0011](adr/0011-monthly-partitions-and-retention-by-dropping-partitions.md)); once a month has rows there, `ensure_monthly_partition` cannot create its partition and reports it `blocked` on every `npm run maintenance`, and the rows stay in the default partition, readable but out of reach of retention by dropping partitions | A maintenance step that, in one transaction, moves a blocked month's rows out of the default partition, creates the partition and moves them back in |
| TD-14 | `test/integration/pgbouncer.test.ts` runs only where `PGBOUNCER_URL` is set, and CI has no PgBouncer | The change that added it (#55) was made by the delivery agent, which may not edit `.github/workflows/`; without the variable the suite is skipped, so CI proves the pooled path only against PostgreSQL directly, plus the static scan in `test/unit/infrastructure/session-state.test.ts` | A maintainer adds a PgBouncer service in transaction mode (the `pgbouncer/` config) to the `test` job of `ci.yml` and sets `PGBOUNCER_URL` there |
| TD-15 | The criteria of #10 that depend on the worker drain are not proven yet | The drain does not exist (TD-05); the plan on #10 leaves it to a later sub-issue. Until it lands, the tests prove only that a month with a queued message is kept (`maintenance-retention.test.ts`), not that it is dropped once drained. Since #64 the drain's claim (`PostgresMessageQueue`) exists and is among the hot queries of `hot-query-plans.test.ts`, planned through `outbox_available_at`, but nothing in the worker runs it yet | The drain's sub-issue of #10 adds a retention test where a month is dropped once its `outbox` rows are acked, and updates [ADR 0011](adr/0011-monthly-partitions-and-retention-by-dropping-partitions.md), "How it is proven" |
| TD-16 | The criteria of #10 that depend on status webhooks are not proven yet | No webhook is delivered or stored yet; the plan on #10 leaves them to its last sub-issue. Whether webhook deliveries are partitioned and dropped with their month, and whether their queries stay on index scans, is undecided | The webhooks' sub-issue of #10 records that decision in [ADR 0011](adr/0011-monthly-partitions-and-retention-by-dropping-partitions.md), proves it in `maintenance-retention.test.ts` and `hot-query-plans.test.ts`, and adds the tests to "How it is proven" |
