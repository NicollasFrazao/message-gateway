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
| ~~TD-05~~ | ~~The worker only checks the database and runs maintenance; it drains nothing yet~~ | Closed by #66: `src/worker.ts` runs `PostgresMessageQueue.consume` with `deliverMessage` as the handler, so queued messages are sent, retried or given up, and their outbox rows acknowledged | — |
| TD-06 | The worker logs with `console`, not with the API's structured logger | One logger dependency (Fastify's) for now | A shared logger once the worker has real work |
| TD-07 | Dependabot ignores TypeScript majors | typescript-eslint does not support TypeScript 7 yet | Remove the `typescript` ignore rule in `.github/dependabot.yml` once typescript-eslint supports 7.x |
| ~~TD-08~~ | ~~`lint:openapi` runs in `npm run gate` but is not a CI job yet~~ | Closed by #87: the `openapi` job in `ci.yml` runs `npm run lint:openapi` and is a required check | — |
| TD-09 | `account:create` writes the account and its first key in two statements, not one transaction | The first transaction port, `SubmissionUnitOfWork` (#38), is scoped to submissions on purpose (architecture.md, "Transactions"); a failure between the two writes leaves an account without a key, which is harmless and visible | An account unit of work port with the same pattern, used by `createAccount` |
| TD-10 | API keys can be revoked only in SQL (`UPDATE api_keys SET revoked_at = now() WHERE id = ...`) | No key-management route is in the plan yet | A key-management route or script |
| TD-11 | The `Metrics` counters (`rate_limiter_unavailable`) are kept in each API process and exposed nowhere | #45 needed the seam, an `increment(name)` port with the in-process `InProcessMetrics` adapter, before choosing an exporter; until then the `warn` log line that comes with each count is what an operator sees | A metrics endpoint or exporter (such as Prometheus) that reads the counters, aggregated across replicas |
| TD-12 | `message_batches` is not partitioned | #52 partitioned only `messages` and `message_events`, the tables that grow with every submission ([ADR 0011](adr/0011-monthly-partitions-and-retention-by-dropping-partitions.md)); a batch row is written once per batch request, so the table grows far slower. Its primary key already holds `created_at` | A migration that partitions it by month the way `007_partition_messages_by_month.sql` does, and `message_batches` added to the tables `PostgresDatabaseMaintenance` prepares |
| TD-13 | Rows in a `DEFAULT` partition are never moved to their month | The default partitions are a safety net for a missed maintenance run or a far-future `created_at` ([ADR 0011](adr/0011-monthly-partitions-and-retention-by-dropping-partitions.md)); once a month has rows there, `ensure_monthly_partition` cannot create its partition and reports it `blocked` on every `npm run maintenance`, and the rows stay in the default partition, readable but out of reach of retention by dropping partitions | A maintenance step that, in one transaction, moves a blocked month's rows out of the default partition, creates the partition and moves them back in |
| TD-14 | `test/integration/pgbouncer.test.ts` runs only where `PGBOUNCER_URL` is set, and CI has no PgBouncer | The change that added it (#55) was made by the delivery agent, which may not edit `.github/workflows/`; without the variable the suite is skipped, so CI proves the pooled path only against PostgreSQL directly, plus the static scan in `test/unit/infrastructure/session-state.test.ts` | A maintainer adds a PgBouncer service in transaction mode (the `pgbouncer/` config) to the `test` job of `ci.yml` and sets `PGBOUNCER_URL` there |
| ~~TD-15~~ | ~~The criteria of #10 that depend on the worker drain are not proven yet~~ | Closed by #66: `maintenance-retention.test.ts`, "drops a month once the drain has delivered its messages and removed their outbox rows", drains a month's outbox with `PostgresMessageQueue` and `deliverMessage` and then drops it; [ADR 0011](adr/0011-monthly-partitions-and-retention-by-dropping-partitions.md), "How it is proven", lists it | — |
| TD-16 | The criteria of #10 that depend on status webhooks are not proven yet | Every status event writes the deliveries it owes in `webhook_deliveries` (`015`), in its own transaction, a webhook's delete cancels its pending ones, and the worker posts them, recording one row per post in `webhook_delivery_attempts` (`017`) ([ADR 0019](adr/0019-webhook-delivery-retries-classified-by-response-under-a-24-hour-deadline.md)); but both tables are unpartitioned and outside the monthly retention, so they grow with every event and every attempt until a retention exists; the plan on #10 leaves it to its last sub-issue. Whether webhook deliveries and their attempts are partitioned and dropped with their month, and whether their queries stay on index scans, is undecided | The webhooks' sub-issue of #10 records that decision in [ADR 0011](adr/0011-monthly-partitions-and-retention-by-dropping-partitions.md), proves it in `maintenance-retention.test.ts` and `hot-query-plans.test.ts`, and adds the tests to "How it is proven" |
| TD-17 | A provider callback for a message accepted before its `sent` commit is dropped | Delivery commits `sent` (with the provider message id) in a transaction after the provider call returns; a provider fast enough to call back before that commit finds no `sent` message, and the callback is a 204 no-op by design ([ADR 0014](adr/0014-provider-callbacks-signed-with-hmac-over-the-timestamp-and-raw-body.md)). The message stays `sent` | Answer such a callback with a retryable status, or store unmatched callbacks and apply them once the `sent` commit lands |
| TD-18 | Messages sent before migration `011` cannot be matched by a provider callback | Their `provider_message_id` is null: the id was not stored before #77, and no backfill is possible, as the simulated providers kept no record of it. Their callbacks are 204 no-ops, and they stay `sent` | Nothing, unless a real provider (TD-02) can list its ids; they age out with their month's partition |
