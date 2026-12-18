# message-gateway: context index

The knowledge base of this repository, for people and for coding agents. Start with the project
overview, then open the guide the task needs.

## Mandatory for anyone editing this repository

**Before editing any file, read [`development-conventions.md`](/.context/docs/development-conventions.md).**
It is the normative file: the quality gate to run before every commit, the layer rules, the
documentation and readability rules the lint enforces, commits and branches, and the language
everything is written in. Its rules are commands, not background reading.

Two more readings, each with the moment it applies:

- **before changing the schema, a migration or anything that writes to the outbox** —
  [`architecture.md`](/.context/docs/architecture.md), sections "Layers" and "Database", and the
  [database specialist](/.context/agents/database-specialist.md) playbook;
- **before writing a test that touches the database** —
  [`testing-strategy.md`](/.context/docs/testing-strategy.md), section "Integration tests".

> **This file is the source of the agent surfaces.** `AGENTS.md`, `.claude/CLAUDE.md` and
> `.github/copilot-instructions.md` are byte-for-byte copies of `.context/docs/README.md`, written by
> `npm run export:context` and verified by `npm run check:context` (a CI job), which also fails on
> any template gap left under `.context/`. Edit this file, never a copy. The rules themselves are not
> copied into the surfaces: they live in `development-conventions.md`, one hop away, so there is a
> single place to change them.

## Guides

| Guide | What it answers |
| --- | --- |
| [Project overview](/.context/docs/project-overview.md) | What the service does, for whom, what it deliberately does not do, and the delivery phases |
| [Architecture](/.context/docs/architecture.md) | Layers and their import rules, composition roots, configuration, database |
| [API conventions](/.context/docs/api-conventions.md) | The HTTP contract of every route: auth, snake_case, validation, problem details, request id, OpenAPI |
| [Development conventions](/.context/docs/development-conventions.md) | **Normative.** Quality gate, code rules, commits, branches, PRs, language |
| [Development workflow](/.context/docs/development-workflow.md) | Setup, day-to-day commands, recipes (new migration, new route) |
| [Testing strategy](/.context/docs/testing-strategy.md) | Test layers, the integration database, coverage |
| [Data flow](/.context/docs/data-flow.md) | A request through the API today, and the message path the phases build |
| [Glossary](/.context/docs/glossary.md) | Domain vocabulary and the only abbreviations allowed in names |
| [Security](/.context/docs/security.md) | Threat model, what is out of scope, how to report a vulnerability |
| [Tooling](/.context/docs/tooling.md) | Every npm script, hook and CI job, and what each one catches |
| [Technical debt](/.context/docs/tech-debt.md) | Known gaps, with the reason they are still open |
| [Decision records](/.context/docs/adr/README.md) | Why decision records, why a PostgreSQL outbox, why simulated providers, why recorded delivery events, why idempotency is stored with the response, why rate limits live in Redis and fail open, why delivery is at least once under leases, why bulkheads are per provider and per worker, why messages are partitioned by month, why PostgreSQL is reached through `pg` and plain SQL without an ORM, why circuit breakers are shared in Redis and fail open, why provider callbacks are signed with HMAC over the timestamp and raw body, why the drain works in claimed batches with grouped writes, why webhooks are a resource routed per message and signed as provider callbacks are, why a message may name its webhooks, why a message may carry its own expiry under the global deadline, why webhook deliveries are retried by response class under a 24-hour deadline, why real providers are selected per provider by kind, made idempotent by a provider store and their account faults mapped so the breaker and failover act |

## Agents and skills

Playbooks tailored to this repository, for agents that support them:

- [`agents/code-reviewer.md`](/.context/agents/code-reviewer.md), [`agents/database-specialist.md`](/.context/agents/database-specialist.md), [`agents/test-writer.md`](/.context/agents/test-writer.md)
- [`skills/code-review`](/.context/skills/code-review/SKILL.md), [`skills/commit-message`](/.context/skills/commit-message/SKILL.md), [`skills/test-generation`](/.context/skills/test-generation/SKILL.md)

## Repository map

- `src/config.ts` — the only module that reads the environment (`NODE_ENV`, `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `API_DATABASE_POOL_SIZE`, `WORKER_DATABASE_POOL_SIZE`, `PORT`, `LOG_LEVEL`, `API_KEY_CACHE_TTL_SECONDS`, `REDIS_URL`, `RATE_LIMIT_FAIL_CLOSED`, `IP_RATE_LIMIT_PER_SECOND`, `IP_RATE_LIMIT_BURST`, `TRUST_PROXY`, `MAX_QUEUE_LAG_SECONDS`, `MESSAGE_RETENTION_MONTHS`, `MESSAGE_TTL_SECONDS`, `RETRY_BASE_DELAY_MS`, `RETRY_MAX_DELAY_MS`, `RETRY_MAX_ATTEMPTS`, `WORKER_MAX_IN_FLIGHT`, `WORKER_SHUTDOWN_DEADLINE_MS`, `CIRCUIT_BREAKER_FAILURE_THRESHOLD`, `CIRCUIT_BREAKER_WINDOW_MS`, `CIRCUIT_BREAKER_COOLDOWN_MS`, `CALLBACK_TIMESTAMP_TOLERANCE_SECONDS`, `CALLBACK_BASE_URL`, `WEBHOOK_TIMEOUT_MS`, `WEBHOOK_MAX_ATTEMPTS`, `WEBHOOK_RETRY_BASE_DELAY_MS`, `WEBHOOK_RETRY_MAX_DELAY_MS`, `WEBHOOK_MAX_IN_FLIGHT`, `PROVIDERS` and each provider's `PROVIDER_<NAME>_*`: `PROVIDER_<NAME>_KIND` first (`simulated` by default, or `ses`; `aws_sms` refused as not supported yet), then that kind's own variables, a variable of the other kind refused (`PROVIDER_<NAME>_CALLBACK_SECRET` for a simulated one; `_REGION`, `_FROM_ADDRESS`, `_CONFIGURATION_SET` and `_TIMEOUT_MS` for an `ses` one, which delivers `email` only), `ROUTE_EMAIL`, `ROUTE_SMS`, `ROUTE_PUSH`), validated with zod; `ProviderSettings` is a union on `kind`; builds the route plan of each channel
- `src/api.ts` — composition root of the API process: config, pool, Redis client, the provider callbacks' secrets and delivery unit of work, the webhooks' repository and destination guard, the webhook deliveries' repository, HTTP app, listen
- `src/worker.ts` — composition root of the worker process: drains the outbox with `deliverMessages`, two transactions per claimed batch, through the providers it builds by their kind (simulated ones, which call back the API at `CALLBACK_BASE_URL` with signed status callbacks, and `SesEmailProvider` over the SES client and the `PostgresProviderIdempotencyStore`), routed by circuit breakers shared in Redis and bounded by a bulkhead per provider under a global in-flight limit; dispatches the webhook deliveries in a second loop with `dispatchWebhookDeliveries` through `HttpWebhookSender` (`WEBHOOK_*`); runs maintenance every hour, one instance at a time, and on SIGTERM stops both loops claiming, waits up to `WORKER_SHUTDOWN_DEADLINE_MS`, releases unfinished rows and closes the pool
- `src/migrate.ts` — entry point of `npm run migrate`
- `src/webhook-verify.ts` — the standalone webhook verifier receivers copy: `sign` and `verify` of `X-Webhook-Signature` (`t=<unix>,v1=<hex>`), its only import `node:crypto`; an entry point for `no-orphans` and knip
- `src/create-account.ts` — entry point of `npm run account:create -- --name <name>`
- `src/maintenance.ts` — entry point of `npm run maintenance`: the monthly partitions of the current month and the three after it, retention by dropping older months, idempotency key expiry
- `src/http/` — Fastify app, the API conventions (problem details, request id, case mapping, zod validation and the raw body, auth, rate limits, backpressure, ETags and `If-Match`, OpenAPI) and the routes, the signed provider callbacks, the webhooks and their deliveries (list, read with the attempt history, and the manual attempt of a failed one) among them
- `src/infrastructure/` — `pg` pool, database probe, migration runner, PostgreSQL repositories (`PostgresWebhookRepository` among them, its creates serialised per account by an advisory transaction lock, its delete cancelling the webhook's pending deliveries in the same transaction, and beside it `PostgresWebhookDispatchReader`, the dispatcher's read of webhooks, deleted ones included), the API's reads and requeue of a webhook's deliveries (`PostgresWebhookDeliveryRepository`: the list newest first by cursor, a delivery with its attempts, and the requeue of a `failed` one of a live webhook), the Redis client and probe, the Redis token bucket and circuit breakers (`RedisRateLimiter`, `RedisBreakerStore`, over `redis-script.ts`; the only home of `ioredis`), the in-process metrics counters, the outbox lag (`PostgresQueueStats`), the outbox drain under leases (`PostgresMessageQueue`, over the loop in `lease-consumer.ts`, generic over the claimed row and the verdict), the webhook deliveries' drain under the same leases (`PostgresWebhookDeliveryQueue`, its settles, requeues and attempt rows in one transaction), the delivery transactions (`PostgresDeliveryUnitOfWork`, over `runInTransaction` in `transaction.ts`), the database maintenance (`PostgresDatabaseMaintenance`), the simulated providers, their seeded generator and their HTTP callback sender (`providers/`), the webhook destination guard (`DnsWebhookDestinationGuard`: `dns.lookup` and one `net.BlockList` of the private and reserved ranges, in `blocked-addresses.ts`), the webhook sender (`HttpWebhookSender`, over `node:http` and `node:https`, its custom `lookup` refusing a blocked address at connect time), the live webhooks' reader and the webhook deliveries' writer of both transaction scopes (`postgres-webhook-deliveries.ts`), the provider idempotency store (`ProviderIdempotencyStore`, an infrastructure seam and not a port: claim, settle and release of a send by provider and idempotency key, `PostgresProviderIdempotencyStore` over `provider_idempotency_keys`, its in-memory twin in `test/support/`), the real providers' idempotency helper (`IdempotentSend` in `providers/idempotent-send.ts`: a settled key replays its answer, another worker's claim answers `send_in_progress`, an expired claim is taken over, final answers settled and retryable ones released, an overlap in one process joins the call in flight) and the first real provider (`SesEmailProvider` in `providers/ses-email-provider.ts`, on `@aws-sdk/client-sesv2` `SendEmail`: `createSesClient` with the SDK's retries off, a request timeout and the default credential chain only, and the pure `mapSesError`; the only home of `@aws-sdk`; built by the worker for `PROVIDER_<NAME>_KIND=ses`, ADR 0020), the system clock and timer, `node:crypto` adapters (API keys, ids, and the HMAC of provider callbacks in `hmac-callback-signatures.ts`, and of webhook deliveries in `hmac-webhook-signatures.ts`, which delegates to `src/webhook-verify.ts`)
- `src/domain/` — the message model (created, or restored from the store), accounts, the delivery rules, webhooks (URL rules, event types, secret rotation with a 24-hour overlap) and the webhook delivery rules (`decideAfterWebhookAttempt`: classification, backoff, `Retry-After`, the 24-hour deadline)
- `src/application/` — the ports (repositories, the webhooks' among them, the outbox, the submission unit of work, the rate limiter, metrics, queue stats, the message queue and its timer, the delivery unit of work, the breaker store, database maintenance, the provider, the callback signatures, the webhook signatures, the webhook destination guard, the webhook sender, the webhook delivery queue, the dispatcher's webhook reader, the API's webhook delivery repository) and the use cases (accounts, authentication, opt-outs, message submission, delivery, provider callbacks, webhooks, the webhook deliveries' list, read and manual attempt (`webhookDeliveryUseCases`), maintenance), the receivers of a status event among the webhooks (`webhookReceivers`) and the fan-out that writes their deliveries in the event's transaction (`writeWebhookDeliveries`, in the submissions, both delivery transactions and the provider callbacks), the API's representation of a message and the webhook payload built from it, the drain's batch handler, which delivers a claimed batch in one transaction before its provider calls and one after, the webhook dispatcher's batch handler (`dispatchWebhookDeliveries`), which signs and posts a claimed batch at once and classifies each result, and the per-provider bulkheads of a worker
- `pgbouncer/` — the PgBouncer configuration of the docker compose: transaction mode, the pool sizes of the connection budget
- `migrations/` — `NNN_description.sql`, applied in name order and recorded in `schema_migrations`; `messages` and `message_events` are partitioned by month since `007`; `outbox` carries the drain's lease and claim token since `010`; `messages` carries the provider message id of the accepted send since `011`, indexed with the provider for the callbacks since `012`; `webhooks`, soft-deleted and fenced by `version`, since `013`; `messages` carries the webhooks it names since `014`; `webhook_deliveries`, one row per status event and receiving webhook, since `015`; `messages` carries its own expiry since `016`; `webhook_delivery_attempts`, one row per post of a webhook delivery, since `017`; `webhook_deliveries` carries the attempt limit and the deadline of a manual attempt since `018`; `provider_idempotency_keys`, one row per send to a real provider, claimed then settled, since `019`
- `test/unit/`, `test/integration/` — Vitest; integration runs against a real PostgreSQL and Redis; `test/contract/` holds the suites both run against each repository
- `eslint-rules/` — local readability rules, with RuleTester tests
- `scripts/` — `check-context-surfaces.mjs` (export and check of the agent surfaces and template gaps), `openapi-dump.ts` (the document `lint:openapi` lints)
- `.github/` — CI, CodeQL, Dependabot, PR and issue templates, CODEOWNERS
