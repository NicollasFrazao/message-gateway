---
type: doc
name: architecture
description: Layers and their import rules, composition roots, configuration and the database
category: architecture
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Architecture

A Node.js service in two processes over one PostgreSQL 16 database: the **API** accepts requests,
the **worker** delivers messages. PostgreSQL is the source of truth for messages, the outbox and
idempotency keys; neither process holds state between requests or jobs, so both scale by running
more replicas ([ADR 0002](adr/0002-transactional-outbox-in-postgresql.md)). The rate limit buckets
live in **Redis**, shared by every API replica and consulted on the request path; they are best
effort, and the API fails open without them ([ADR 0006](adr/0006-distributed-rate-limits-in-redis-failing-open.md)).

## Layers

```
src/
  domain/          the message model, its states and rules                  imports nothing
  application/     use cases and the ports (interfaces) they need            imports domain
  infrastructure/  pg pool, Redis client, probes, migrations, adapters      imports application, domain, packages
  http/            Fastify app, routes, zod request schemas                  imports application, domain, packages
  worker/          the outbox drain loop and its scheduling                  imports application, domain, packages
  config.ts        environment variables, validated with zod                 imports zod
  webhook-verify.ts the webhook signature, signed and verified, standalone     imports node:crypto only
  api.ts           composition root of the API process                       imports everything it wires
  worker.ts        composition root of the worker process                    imports everything it wires
  migrate.ts       entry point of `npm run migrate`                          imports config, infrastructure
  create-account.ts entry point of `npm run account:create`                  imports everything it wires
  maintenance.ts   entry point of `npm run maintenance`                      imports everything it wires
  smoke-aws.ts     entry point of `npm run smoke:aws`, opt-in                imports config, infrastructure
```

See "What exists today" below for what each layer holds so far. The rules below hold for every
layer, empty ones included.

### Layer rules

Checked by `npm run check:architecture` (dependency-cruiser, `.dependency-cruiser.cjs`):

| Rule | Why |
| --- | --- |
| `domain-imports-nothing` | The message rules are testable in microseconds and cannot depend on I/O by accident. |
| `application-imports-only-domain` | Use cases depend on interfaces (ports), so persistence, providers and time are swappable and visible in one place. |
| `adapters-do-not-import-each-other` | `src/http/` and `src/worker/` reach `src/infrastructure/` only through what the composition roots `src/api.ts` and `src/worker.ts` hand them. |
| `config-only-in-composition-roots` | The environment is read in one place, once, at startup. The roots are `src/api.ts`, `src/worker.ts`, `src/migrate.ts`, `src/create-account.ts`, `src/maintenance.ts` and `src/smoke-aws.ts`. |
| `no-circular` | A cycle makes module load order matter. Type-only imports count too. |
| `redis-only-in-infrastructure` | `ioredis` is an adapter detail: the rest of `src/` reaches Redis through the `RateLimiter` port and the `redis` probe. |
| `pg-only-in-infrastructure` | `pg` is an adapter detail: the rest of `src/` reaches PostgreSQL through the application's ports and the database probe ([ADR 0012](adr/0012-postgresql-through-pg-and-plain-sql-without-an-orm.md)). |
| `aws-sdk-only-in-infrastructure` | `@aws-sdk/*` is an adapter detail: the rest of `src/` reaches a real provider through the `Provider` port. See [Real providers](#real-providers). |
| `no-orphans`, `not-to-unresolvable`, `no-dev-dependencies-in-src`, `src-does-not-import-tests` | Dead modules, broken imports, production code that needs a devDependency, and tests leaking into the build. |

## What exists today

| Layer | Holds |
| --- | --- |
| `src/domain/` | The rules of delivery and the account, as pure code (below) |
| `src/application/` | The ports and the account use cases (below) |
| `src/worker/` | Nothing yet: the drain's loop is `lease-consumer.ts` in `src/infrastructure/`, and `src/worker.ts` wires it to `deliverMessages` |
| `src/infrastructure/` | The `pg` pool, the database probe, the migration runner, the PostgreSQL repositories, the Redis client and probe (`redis.ts`), the token bucket (`redis-rate-limiter.ts`), the circuit breakers (`redis-breaker-store.ts`), the `EVALSHA` runner both share (`redis-script.ts`), the in-process counters (`in-process-metrics.ts`, exposed nowhere yet: TD-11), the database maintenance (`postgres-database-maintenance.ts`), the `node:crypto` adapters (`crypto-key-generator.ts`, `hmac-callback-signatures.ts`, and `hmac-webhook-signatures.ts`, which delegates to `src/webhook-verify.ts`), the webhook destination guard (`dns-webhook-destination-guard.ts`) and the webhook sender (`http-webhook-sender.ts`, `HttpWebhookSender` over `node:http` and `node:https`: one `timeoutMs` for connecting and the status line, no redirect followed, the body discarded past 64 KiB, and a custom `lookup` that refuses a blocked address at connect time), both over the private and reserved ranges of `blocked-addresses.ts`, the simulated providers and the real ones, `SesEmailProvider` and `AwsSmsProvider`, over the `idempotent-send.ts` helper and the shared timeout and status checks of `aws-errors.ts` (see [Real providers](#real-providers)), and the system clock |
| `src/http/` | The Fastify app, the API conventions and the routes (below) |

### The domain

Pure TypeScript: no I/O, no clock (time is a parameter), no randomness (a random source is a
parameter), no package. Every refusal is a `DomainError` subclass with a stable `code`.

| Module | What it holds |
| --- | --- |
| `channel.ts` | `Channel`: `email`, `sms`, `push` |
| `recipient.ts` | `EmailAddress` (domain lower-cased, at most 254 characters), `PhoneNumber` (E.164, separators stripped), `DeviceToken` (32 to 4096 of `[A-Za-z0-9:_-]`) |
| `content.ts` | E-mail, SMS and push content with named limits; `countSmsSegments` for GSM-7 and UCS-2 |
| `string-map.ts` | The flat, size-limited string map behind message metadata and push data |
| `message.ts` | `Message`, its factory, `Message.restore(snapshot)`, which rebuilds a stored message with its status, attempts and last provider (and no events until it moves), and the delivery state machine, which records a `MessageEvent` per transition ([ADR 0004](adr/0004-delivery-state-machine-with-recorded-events.md)) |
| `routing.ts` | `RoutePlan` per channel and `nextProvider`, which skips open breakers and the provider just tried |
| `circuit-breaker.ts` | `CircuitBreaker`, an immutable value: closed, open, half-open; `restore(settings, memory)` rebuilds one from the `BreakerMemory` a store kept, and `cooldownEndsAt()` says when an open one lets a probe through |
| `retry-policy.ts` | Result classification, exponential backoff with full jitter, attempts and the `expiresAt` deadline |
| `webhook-delivery.ts` | `decideAfterWebhookAttempt({ policy, result, attempt, now, deadline, random })` → `delivered`, `retry` at a time, or `failed` with its reason, each with the attempt's status code and reason: a 2xx delivered; a 408, a 429, a 5xx, a timeout and a connection error retried after `Retry-After` (`parseRetryAfterMs`: delta seconds or an IMF-fixdate HTTP date relative to `now`; anything else falls back) or `backoffDelayMs`; any other status, a 3xx included, failed as `http_<code>`, a blocked address as `blocked_address`; `attempts_exhausted` at `policy.maxAttempts`, `expired` when the retry would be due at or after the deadline, `webhookDeliveryDeadline(createdAt)`, 24 hours after the delivery was written; `manualAttemptRenewal(attempts, now)` gives the attempt limit (`attempts + 1`) and the deadline (`now` plus 24 hours) a manual attempt renews ([ADR 0019](adr/0019-webhook-delivery-retries-classified-by-response-under-a-24-hour-deadline.md)) |
| `fingerprint.ts` | `messageFingerprint`, the idempotency fingerprint of a normalised message; `batchFingerprint`, that of a batch's items as submitted |
| `message-batch.ts` | `MessageBatch` (1 to 1000 items, `BATCH_MAX_ITEMS`), the four outcomes of an item (`BatchItemResult`) and the counts derived from them, so they always add up to the item count |
| `idempotency-key.ts` | `parseIdempotencyKey`: 1 to 255 characters (`IDEMPOTENCY_KEY_MAX_LENGTH`), or `InvalidIdempotencyKeyError` |
| `account.ts` | `Account` (`id`, trimmed `name`, `rateLimit` with `perSecond` and `burst`) and `DEFAULT_RATE_LIMIT`; `Account.create` checks the same rules as the `accounts` CHECKs |
| `errors.ts` | `DomainError` and its typed subclasses |

### The application

Imports only the domain: no package and no Node built-in, so randomness, hashing, ids and time come
through ports.

| Module | What it holds |
| --- | --- |
| `ports.ts` | `AccountRepository` (`create`, `findById`), `ApiKeyRepository` (`create`, `findActiveByHash` → the key with its account's `rateLimit`, joined in one query, `revoke`), `OptOutRepository` (with `findOptedOut`, many pairs in one read), `MessageRepository` (`insert`, `insertMany` for a batch, `findById` → the `StoredMessage` read model, `listEvents` by `seq`, `list` newest first → `MessageSummary`), `IdempotencyStore` (`tryLock`, `find`, `save` for a message key; `tryLockMany`, `findMany`, `saveMany` for keys in the `message` or `batch` namespace), `Outbox` (`add`, `addMany`; writer only), `MessageBatchRepository` (`insert`, `findById` → `StoredMessageBatch`), `SubmissionUnitOfWork` (`run(work)`, see [Transactions](#transactions)), `DeliveryUnitOfWork` (`run(work)` over a `DeliveryScope`: `load(key)` → the message rebuilt with `Message.restore`, locked, or `null`; `loadMany(keys)` → one message or `null` per key, in the order given, locked in key order; `loadByProviderMessage({ provider, providerMessageId })` → the newest message with that last provider and provider message id, locked, or `null`; `save(message)`; `saveMany(messages)`, one statement per table), `CallbackSignatures` (`sign(secret, timestamp, rawBody)` → `sha256=<hex>`, `verify(...)` in constant time; see [ADR 0014](adr/0014-provider-callbacks-signed-with-hmac-over-the-timestamp-and-raw-body.md)), `WebhookSender` (`send({ url, headers, body })` → a `WebhookSendResult`: `response` with `statusCode` and the raw `retryAfter`, `timeout`, `connection_error` with a `reason`, or `blocked_address`, each with its `durationMs`; it never throws for a network outcome, and classifying the result is the application's), `WebhookDispatchReader` (`findManyIncludingDeleted(ids)` → a `WebhookDispatchTarget` `{ webhook, deleted }` per webhook found, across accounts, in one read; a port of its own, since `WebhookRepository` serves the API, scoped to an account and blind to deleted webhooks), `WebhookSignatures` (`sign(secrets, rawBody, nowSeconds)` → `t=<unix>,v1=<hex>`, one `v1` per secret, current first, `RangeError` on an empty list; see [The webhook verifier](#the-webhook-verifier) and [ADR 0016](adr/0016-webhooks-as-a-resource-per-message-routing-and-signatures-shared-with-the-dispatcher.md)), `RateLimiter` (`consume(key, cost, policy)` → `RateLimitDecision`, see [Rate limits](#rate-limits)), `Metrics` (`increment(name)`, fire and forget), `QueueStats` (`snapshot()` → `{ pending, oldestPendingAgeSeconds }`, see [Backpressure](#backpressure)), `MessageQueue` (`consume(handler, { concurrency, signal, shutdownDeadlineMs, onIncident? })` → `ConsumeSummary`, the `DeliveryBatchHandler` given each claimed batch and answering one `DeliveryVerdict` per delivery, in order: `ack`, `retry_later` at a time or `release`, due again at an optional time; `concurrency` counts deliveries in flight; `stats()` → `QueueSnapshot`; see [Outbox claims](#outbox-claims)), `Timer` (`wait(ms, signal)`), `DatabaseMaintenance` (`runExclusively(work)` → the result, or `undefined` when another instance holds the run; `ensureMonthlyPartitions(months)` → a `created`, `exists` or `blocked` outcome per table and month; `dropMonthlyPartitionsBefore(month)` → a `dropped`, `referenced` or `locked` outcome per partition; `expireIdempotencyKeys(createdBefore)` → a `BatchedDeletion` `{ deleted, batches }`; `deleteDeliveredWebhookDeliveries(deliveredBefore)` → a `BatchedDeletion`, the delivered deliveries and their attempts gone, every other status kept; see [Partitions](#partitions)), `Clock`, `IdGenerator`, `KeyGenerator` (random secret, SHA-256), `LiveWebhookReader` (`liveOf(accountIds)`) and `WebhookDeliveryWriter` (`addMany(deliveries)` of `NewWebhookDelivery`, whose `payload` is a `WebhookPayload`), on both transaction scopes, `WebhookDeliveryQueue` (`consume(handler, options)` → `ConsumeSummary`, the `WebhookDeliveryBatchHandler` given each claimed batch of `ClaimedWebhookDelivery` and answering one `WebhookDeliveryVerdict` per delivery, in order: `settle` as `delivered`, `failed` or `cancelled` with the last status code, the reason and an optional `WebhookAttemptRecord`, `retry_later` at a time with the attempt it records, or `release`, due again at an optional time; `ConsumeOptions` and `QueueIncident` take the claim type, `ClaimedDelivery` by default; see [Webhook delivery claims](#webhook-delivery-claims)), `WebhookDeliveryRepository` (the API's side of the deliveries, every method scoped by account and webhook: `list({ accountId, webhookId, status?, event?, limit, before? })` → `WebhookDeliverySummary[]` newest first by (`createdAt`, `id`), `before` a `WebhookDeliveryCursor`; `findById({ accountId, webhookId, id })` → `WebhookDeliveryDetail`, the summary plus its `attemptHistory` of `WebhookAttemptView` in attempt order, or `null`; `requeue({ accountId, webhookId, id, now, attemptLimit, deadline })` → the detail of a `failed` delivery of a live webhook made `pending` and due at `now` with its own attempt limit and deadline, or `null`; see [Webhook delivery reads](#webhook-delivery-reads)) |
| `errors.ts` | `ApplicationError` with a stable `code`: `unauthenticated`, `not_found`, `idempotency_key_in_flight` (`IdempotencyKeyInFlightError`), `idempotency_key_reused` (`IdempotencyKeyReusedError`), `invalid_signature` (a provider callback whose signature cannot be trusted), `precondition_failed` (an `If-Match` that names another version), `unknown_webhook` (`UnknownWebhookError`: a submission names a webhook that is not an enabled, live one of the account), `webhook_limit_reached`, `webhook_url_not_allowed`; an optional `field`, the camelCase path into the request of the value refused (`webhookIds/1`), which the HTTP layer turns into a pointer; and `RateLimiterUnavailableError`, which is not one: no request is refused, the limit is unknown |
| `api-key.ts` | The key format: `mgw_` and 32 random bytes in base64url; the 12-character display prefix |
| `create-account.ts` | `createAccount`: the account, its first key, and the key in clear once |
| `authenticate.ts` | `Authenticator`: key → `AuthenticatedAccount` (`{ accountId, rateLimit }`), with the TTL cache (see [security.md](security.md)) |
| `get-account.ts` | `getAccount`: the account by id, or `not_found` |
| `opt-outs.ts` | The opt-out use cases: create (idempotent), get, list, delete |
| `webhooks.ts` | The webhook use cases, bound in `webhookUseCases`: `createWebhook` (domain rules, then the `WebhookDestinationGuard`, then `create` under the limit of 10; answers the new `whsec_` secret), `getWebhook`, `listWebhooks` (reads `limit + 1`), `updateWebhook` (a changed `url` asks the guard again; no change writes nothing), `deleteWebhook` and `rotateWebhookSecret`. Each write takes a `VersionPrecondition` (`any`, or the versions `If-Match` listed): another version is `precondition_failed`, a write the repository refuses is `not_found` when the webhook is gone and `precondition_failed` otherwise |
| `message-representation.ts` | `messageRepresentation(source)`, the API's camelCase representation of a message without its events, which the HTTP routes answer with; `representationSourceOf(message)` projects a domain message on it; `webhookPayload({ eventId, eventType, at, message })` → `{ id, event, created_at, data: { message } }`, the message in the API's snake_case, free-form maps untouched. A unit test pins it equal to `GET /v1/messages/{id}` without `events` |
| `webhook-fan-out.ts` | `webhookReceivers(message, eventType, accountWebhooks)` → `{ receivers, skipped }` ([ADR 0017](adr/0017-messages-may-name-their-webhooks-routing-filtered-at-each-event.md)): with named `webhookIds`, only those, in order, each filtered by its `events`, a deleted one skipped as `deleted` and a disabled one as `disabled`; without, every enabled webhook of the account subscribed to the type. `writeWebhookDeliveries(dependencies, scope, messages, now)` is the fan-out every use case that records a status event calls in that event's transaction, after the messages are saved: one `liveOf` of the messages' accounts, then, for each new event of each message, one event id from `ids` and one `NewWebhookDelivery` per receiver, all written with one `addMany`; nothing is read or written when no message has a new event. Each skipped webhook is counted as `webhook_skipped` on `Metrics` and handed to `onWebhookSkipped`, which the composition roots log at debug level. Its `WebhookFanOutDependencies` (`ids`, `metrics`, `onWebhookSkipped`) are part of the dependencies of `submitMessage`, `submitBatch`, `deliverMessages` and `receiveProviderCallback` |
| `messages.ts` | `submitMessage` (idempotent submission in one transaction, [ADR 0005](adr/0005-idempotency-stored-with-the-response.md); when the message names `webhookIds`, the account's webhooks are read once through `SubmitMessageDependencies.webhooks`, before the transaction, and checked by the pure `findUnknownWebhook`, [ADR 0017](adr/0017-messages-may-name-their-webhooks-routing-filtered-at-each-event.md)), `getMessage`, `listMessageEvents` and `listMessages` (each reads `limit + 1` rows), bound in `messageUseCases` |
| `maintenance.ts` | `runMaintenance`, under `runExclusively` (`busy` when another instance holds it): the partitions of the current UTC month and the three after it, with the `blocked` ones apart; the partitions before the `retentionMonths` most recent months dropped, with the `kept` ones apart; the idempotency keys older than 24 hours expired; the webhook deliveries delivered more than 30 days ago deleted with their attempts. `monthsFrom(now, count)` and `oldestRetainedMonth(now, retentionMonths)`, pure `YYYY-MM` arithmetic; `maintenanceWarnings(outcome)`, the lines to log at `warn` |
| `deliver-message.ts` | `deliverMessages(dependencies, deliveries)`, the drain's batch handler, one verdict per delivery in the batch's order, in three phases ([ADR 0015](adr/0015-claimed-batches-with-grouped-delivery-writes.md)): one transaction loads the batch (`loadMany`), prepares each delivery and saves the messages that changed (`saveMany`); the provider calls run at once with no transaction open; one transaction reloads the attempted messages, applies each answer and saves them. Redelivery of a `sent` or final message is an `ack` with no provider call; a `queued` one reads the breakers of its route plan (`BreakerStore.read`, once per channel and batch) and starts an attempt (`nextProvider`) committed as `sending` before the call; a `sending` one, left so by a crash, makes the same attempt again with the same idempotency key `messageId:attempt`; the result goes through `decideAfterAttempt` (`sent` → `ack`, retry → `queued` and `retry_later` at the backoff, give-up → `failed` with `permanent_error`, `attempts_exhausted` or `expired`); expiry is the earlier of the message's own `expiresAt` and `MESSAGE_TTL_SECONDS` after `scheduled_at ?? created_at`, checked before the first attempt, every retry and every failover; a message another consumer took over between the phases is left alone. Each call's outcome is recorded on its provider's breaker (see [Circuit breakers](#circuit-breakers)); when every breaker is open, no attempt is started and the verdict is `retry_later` at the earliest cooldown end. Each call holds a slot of its provider's bulkhead; a provider at its limit leaves the message as it was and the verdict is `release` after `bulkheadRetryDelayMs` (see [Bulkheads](#bulkheads)). A delivery that fails on its own (a provider that throws or is not configured, a channel without a route plan, an answer that does not apply) is reported to `onDeliveryFailed` and gets `retry_later` after `failureRetryDelayMs`, alone; a store failure in either transaction throws, and the queue retries the whole batch |
| `dispatch-webhook-deliveries.ts` | `dispatchWebhookDeliveries(dependencies, deliveries)`, the webhook dispatcher's batch handler, one verdict per delivery in the batch's order: the batch's webhooks read in one `WebhookDispatchReader.findManyIncludingDeleted`; a deleted (or missing) webhook → `settle cancelled` `webhook_deleted`, a delivery claimed past its deadline (its own `deadlineAt`, else `webhookDeliveryDeadline(createdAt)`) → `settle failed` `expired`, both with no attempt; a disabled webhook → `release` after `disabledRetryDelayMs`, counted as `webhook_delivery_skipped_disabled`; otherwise the payload serialised, signed with `secretsAt(now)` and posted with `Content-Type`, `X-Webhook-Id` (the event id), `X-Webhook-Event`, `X-Webhook-Attempt` and `X-Webhook-Signature`, the posts of a batch at once, each result classified by `decideAfterWebhookAttempt`, under that deadline and the retry policy with the delivery's own `attemptLimit` in place of `maxAttempts` when set, into `settle` or `retry_later` with its `WebhookAttemptRecord`; a delivery that throws on its own is reported to `onDeliveryFailed` and released after `failureRetryDelayMs`, with no attempt ([ADR 0019](adr/0019-webhook-delivery-retries-classified-by-response-under-a-24-hour-deadline.md)) |
| `bulkheads.ts` | `Bulkheads`, the calls in flight to each provider in one worker: `tryAcquire(provider)` → a `BulkheadSlot` to `release()` once (idempotent), or `null` at the provider's limit; `inFlight(provider)`. A provider without a limit is bounded only by the drain's concurrency |
| `message-batches.ts` | `submitBatch` (each item validated and its key checked as a single submission's; the account's webhooks read once before the transaction, only when some item names one, and an item naming an unusable one made invalid with `unknown_webhook`; one multi-row write per table in one transaction) and `getBatch`, bound in `messageBatchUseCases` |
| `provider-callbacks.ts` | `verifyProviderCallback` (unknown provider → `not_found`; no secret, a missing or malformed timestamp, one outside `timestampToleranceSeconds` either way, or a wrong signature → `invalid_signature`) and `receiveProviderCallback` (verifies, then in one `DeliveryUnitOfWork` run moves a `sent` message to `delivered`, or to `failed` with the report's reason, default `provider_reported_failure`; anything else changes nothing), bound in `providerCallbackUseCases` |

### The HTTP layer

The conventions every route inherits are in [api-conventions.md](api-conventions.md); the modules:

| Module | What it holds |
| --- | --- |
| `app.ts` | `buildApp({ authenticator, rateLimits, backpressure, trustProxy?, getAccount, optOuts, messages, batches, providerCallbacks, webhooks, digest, probes, requestIds, logger?, extraRoutes? })` |
| `http-constants.ts` | Status codes, header names and media types, by name |
| `problem.ts` | The problem schema, `HttpProblem`, and the error and not-found handlers |
| `request-id.ts` | `genReqId` from `X-Request-Id` or a new id, and the echo on every response |
| `case.ts` | Deep snake_case ⇄ camelCase except inside free-form maps, and JSON Pointers |
| `free-form.ts` | `freeFormMap` marks a zod schema whose keys are the client's data (metadata, push data); `freeFormMapsOf` finds them in a schema |
| `validation.ts` | The zod validator and serializer compilers, the body parser of JSON and Merge Patch, which keeps each raw body (`rawBodyOf`), the per-route media type check (`bodyMediaTypeCheck`), the `Accept` check |
| `auth.ts` | The Bearer `onRequest` hook on `/v1/`, and `authenticatedAccount` / `authenticatedAccountId` for the routes |
| `rate-limit.ts` | The per-IP `onRequest` hook (added before authentication), the per-account `preValidation` hook and the `onSend` hook that writes `RateLimit` / `RateLimit-Policy` (see [Rate limits](#rate-limits)) |
| `backpressure.ts` | The `preValidation` hook, added after the account limit, that answers a `POST` under `/v1/` with 503 `queue_lagging` while the outbox lags (see [Backpressure](#backpressure)) |
| `openapi.ts` | `RouteRegistry`: registers routes, with an optional route-level `preValidation` hook, a strong `ETag` (`strongEtag`), a required `If-Match` (`requiresIfMatch`) and the body's media types (`bodyMediaTypes`), and writes the OpenAPI 3.1 document; a route's `problemHeaders` replaces the headers a problem status documents elsewhere |
| `etag.ts` | Weak `ETag`s and the `If-None-Match` 304; strong `ETag`s of a version (`strongEtag`, `strongConditionalResponses`) and the `If-Match` of a write (`expectedVersionsOf`: 428 without it) |
| `pagination.ts` | `limit`, the opaque cursor, the page body and the `Link` header |
| `routes/` | `health.ts`, `account.ts`, `opt-outs.ts`, `messages.ts`, `message-batches.ts`, `provider-callbacks.ts`, `webhooks.ts`, `openapi.ts` |

### The webhook verifier

`src/webhook-verify.ts` stands outside the layers: its only import is `node:crypto` (a unit test
reads its source and checks it), so a client copies it into its receiver as it is. It exports
`sign(secrets, rawBody, nowSeconds)`, the `X-Webhook-Signature` header of a delivery, and
`verify(secret, rawBody, header, { toleranceSeconds = 300, nowSeconds })`, which accepts when any
`v1` entry matches, refuses a timestamp further than the tolerance either way and any malformed
header, ignores unknown keys, compares with `timingSafeEqual` and never throws. The body is a string
or a `Uint8Array`. The gateway's adapter of the `WebhookSignatures` port, `hmacWebhookSignatures` in
`src/infrastructure/hmac-webhook-signatures.ts`, delegates to its `sign`, so the dispatcher and its
receivers share one implementation of the format. Nothing in `src/` imports `verify`, so the file is
an entry point for dependency-cruiser's `no-orphans` and for knip.

### Real providers

A real provider adapter implements the same `Provider` port as the simulated ones, in
`src/infrastructure/providers/` ([ADR 0020](adr/0020-real-providers-on-aws.md)). `src/worker.ts`
builds each provider by its `PROVIDER_<NAME>_KIND` (see [Configuration](#configuration)):
`simulated`, the default, `ses` or `aws_sms`. Nothing in the tests calls AWS: the SES and SMS tests
stub their clients, and `ses-email-provider-failover.test.ts` runs a stubbed `SesEmailProvider` that
answers a 5xx and a simulated `email_backup` through `deliverMessages`, where the SES breaker opens
and the retry fails over to the backup; `aws-sms-provider-failover.test.ts` does the same for a
stubbed `AwsSmsProvider` and a simulated `sms_backup`.

- **`idempotent-send.ts`**, `IdempotentSend`, makes a real provider idempotent by
  `ProviderRequest.idempotencyKey` over the provider idempotency store
  (`ProviderIdempotencyStore`, `provider_idempotency_keys`, see [Database](#database)), for a
  provider API that takes no idempotency token of its own. `send(idempotencyKey, call)` claims the
  key for `claimTtlMs`, on the injected `Clock`, and then:
  - a settled key answers its stored `accepted` or `permanent_error` without a call;
  - a claim another worker holds answers `transient_error` `send_in_progress`, without a call;
  - a free key, or one whose claim expired, is the caller's, who calls the provider: `accepted` and
    `permanent_error` are settled, `transient_error`, `timeout` and `rate_limited` released, so a
    retry with the same key calls again;
  - a call that throws releases its claim, and the error is rethrown; a claim that throws is
    rethrown with nothing sent;
  - a settle or a release that throws after the call goes to `onStoreError`, and the provider's
    answer is still returned: the send happened, and the claim expires by itself;
  - an overlapping `send` of the same key in the same instance joins the promise in flight, as
    `SimulatedProvider` does, rather than answering `send_in_progress`, a `transient_error` that
    would count against the breaker.

  A `timeout` is released though the provider may have sent: the retry may send twice, the at least
  once of [ADR 0007](adr/0007-at-least-once-delivery-with-idempotent-processing.md).
- **`ses-email-provider.ts`**, `SesEmailProvider`, delivers e-mail through Amazon SES with the API v2
  `SendEmail` (`@aws-sdk/client-sesv2`), through an `IdempotentSend` whose claims hold for the
  request timeout plus a margin of 5 s. It sends `FromEmailAddress`, the recipient as the one
  `ToAddresses`, a `Simple` content of `Subject`, `Body.Text` and `Body.Html` when the content has
  one, all in UTF-8, and `ConfigurationSetName` when one is set. The `MessageId` SES answers is the
  provider message id; an answer without one is `transient_error` `ses_missing_message_id`. A request
  of another channel is `permanent_error` `unsupported_channel`, without a claim. Its client comes
  from `createSesClient({ region, timeoutMs })`: the SDK's own retries off (`maxAttempts: 1`), since
  delivery's retry policy and the breakers own the retries; `timeoutMs` as the connection and the
  request timeout, with `throwOnRequestTimeout` so a late request fails rather than only being
  logged; and no credentials, so the SDK takes them from its default chain only. The client is
  injected as `SesSendClient`, its one `send`, so the tests stub it.
- **`mapSesError(error, now)`**, pure, turns what the client threw into an answer, or `undefined` for
  an error the provider rethrows:

  | SES error | Answer |
  | --- | --- |
  | `MessageRejected` | `permanent_error` `ses_message_rejected` |
  | `BadRequestException` | `permanent_error` `ses_bad_request` |
  | `TooManyRequestsException` | `rate_limited`, `retryAt` one second after `now` |
  | `LimitExceededException` | `transient_error` `ses_limit_exceeded` |
  | `AccountSuspendedException` | `transient_error` `ses_account_suspended` |
  | `SendingPausedException` | `transient_error` `ses_sending_paused` |
  | `MailFromDomainNotVerifiedException` | `transient_error` `ses_mail_from_domain_not_verified` |
  | `NotFoundException` (the configuration set) | `transient_error` `ses_configuration_set_not_found` |
  | `AccessDeniedException`, `UnrecognizedClientException`, `InvalidClientTokenId`, `ExpiredTokenException`, `CredentialsProviderError` | `transient_error` `ses_credentials_rejected` |
  | `TimeoutError`, `RequestTimeout`, `AbortError`, or the code `ETIMEDOUT` or `ESOCKETTIMEDOUT` | `timeout`: SES may have sent |
  | any other service error with `$metadata.httpStatusCode` ≥ 500 | `transient_error` `ses_server_error` |
  | any other service error (with `$metadata`) | `transient_error` `ses_unexpected_error`: an unknown answer never fails a message for good |
  | anything else, such as a refused connection | `undefined`: rethrown, a breaker failure and the row retried after `failureRetryDelayMs` |

  The faults of the account (quota, suspension, paused sending, an unverified domain, a missing
  configuration set, rejected credentials) are `transient_error` rather than `permanent_error`: they
  are not the message's fault, so the breaker opens and the route fails over to the next provider.
- **`aws-sms-provider.ts`**, `AwsSmsProvider`, delivers SMS through AWS End User Messaging SMS with
  `SendTextMessage` (`@aws-sdk/client-pinpoint-sms-voice-v2`), through an `IdempotentSend` whose
  claims hold for the request timeout plus 5 s. It sends the E.164 recipient as
  `DestinationPhoneNumber`, the text as `MessageBody`, and `OriginationIdentity` and `MessageType`
  (`TRANSACTIONAL` or `PROMOTIONAL`) from the settings. The `MessageId` it answers is the provider
  message id; an answer without one is `transient_error` `missing_message_id`, and a request of
  another channel `permanent_error` `unsupported_channel`, without a claim. Its client comes from
  `createSmsClient({ region, timeoutMs })`, built as `createSesClient` builds SES's, and is injected
  as `SmsSendClient`. **`mapSmsError(error, now)`**, pure, maps the errors as the table "SMS errors"
  of [ADR 0020](adr/0020-real-providers-on-aws.md) says: throttling `rate_limited` until its
  `Retry-After`, else `transient_error` `throttled`; `ValidationException` and `ConflictException`
  (an opted-out destination among them) `permanent_error` with their `Reason` in snake case; a
  missing origination identity `permanent_error` `origination_identity_not_found`; a quota, a denied
  access, a 5xx and a network error `transient_error`; a timeout `timeout`.

## Composition roots

- `src/api.ts` reads the configuration, opens the pool (`API_DATABASE_POOL_SIZE` connections on
  `DATABASE_URL`) and the Redis client (`createRedis`), builds
  the repositories, the `PostgresSubmissionUnitOfWork`, the `Authenticator` (with
  `API_KEY_CACHE_TTL_SECONDS`), the rate limits (`RedisRateLimiter`, `InProcessMetrics`, the IP
  policy and `RATE_LIMIT_FAIL_CLOSED`), the backpressure (`PostgresQueueStats` on the system clock
  and `MAX_QUEUE_LAG_SECONDS`), `TRUST_PROXY`, the provider callbacks (a `PostgresDeliveryUnitOfWork`
  on the same pool, `hmacCallbackSignatures`, each provider's `PROVIDER_<NAME>_CALLBACK_SECRET` and
  `CALLBACK_TIMESTAMP_TOLERANCE_SECONDS`), the webhooks (a `PostgresWebhookRepository`, shared
  with the message and batch use cases, which check the webhook ids a submission names, a
  `DnsWebhookDestinationGuard` and `http://localhost` allowed only when `NODE_ENV` is `development`,
  `cryptoKeyGenerator` for the secrets; and the `PostgresWebhookDeliveryRepository`, its only reader,
  behind `webhookDeliveryUseCases` and the routes of a webhook's deliveries), the fan-out of the status events of the submissions and
  the callbacks (`uuidIdGenerator`, the `InProcessMetrics` the rate limits count on, and a webhook
  skipped logged at `debug`) and the `database` and `redis` probes, hands
  them to `buildApp`, and listens on `PORT`. The HTTP layer never imports the pool or `node:crypto`: it
  receives functions and objects that implement the application's ports.
- `src/create-account.ts` is the entry point of `npm run account:create -- --name <name>`: it parses
  `--name` with `node:util` `parseArgs`, wires the PostgreSQL repositories and the crypto adapters
  into `createAccount`, prints the account id and the key once, and closes the pool. Like the other
  roots it is excluded from coverage (its parts are tested), a knip entry point (knip finds it through the `account:create` script, so `knip.json` does not
  repeat it), and part
  of dependency-cruiser's `COMPOSITION_ROOTS`, so it may import `src/config.ts` and nothing imports it.
- `src/maintenance.ts` is the entry point of `npm run maintenance`: it wires
  `PostgresDatabaseMaintenance` (on a pool of two: one connection holds the lock, the other works),
  the system clock and `MESSAGE_RETENTION_MONTHS` into `runMaintenance`, prints one line per table
  and month created, dropped or kept, the idempotency keys expired and the delivered webhook deliveries deleted, or `skipped` when a worker
  holds the lock, writes each `maintenanceWarnings` line on stderr, exits 0 either way, and closes
  the pool. Excluded from coverage, a knip entry point through its script, and one of
  dependency-cruiser's `COMPOSITION_ROOTS`, like `src/create-account.ts`.
- `src/smoke-aws.ts` is the entry point of `npm run smoke:aws -- --email <provider>:<address> --sms
  <provider>:<number>`, which the owner runs by hand against a real AWS account; it is in neither CI
  nor the gate. It hands `loadConfig().providers`, the real SDK clients (`awsSmokeClients`), the
  UUID generator and the system clock to `runAwsSmoke` (`src/infrastructure/providers/aws-smoke.ts`)
  and exits with the code it returns. `runAwsSmoke` checks every target before it sends anything:
  the arguments, the configuration, that each named provider is configured, of a real kind and of
  the option's channel, and that the SDK's default chain resolves credentials in each region (a
  `CredentialsProviderError` is reported as "no AWS credentials found in the default chain
  (environment, profile or role)"). It then builds `SesEmailProvider` and `AwsSmsProvider` as the
  worker does, over an `InMemoryProviderIdempotencyStore` and a fresh idempotency key per send, so it
  needs no database and never replays an earlier run, and prints each accepted `MessageId`, or the
  answer and its reason. Credentials are resolved by the SDK and never printed. Excluded from
  coverage (`runAwsSmoke` is unit tested with stubbed clients), a knip entry point through its
  script (so `knip.json` does not repeat it), and one of
  dependency-cruiser's `COMPOSITION_ROOTS`.
- `src/worker.ts` reads the configuration, opens the pool (`WORKER_DATABASE_POOL_SIZE` connections
  on `DATABASE_URL`), builds each provider by its kind (`buildProvider`, a `switch` on
  `settings.kind`): a `simulated` one is a `SimulatedProvider` with the one `FetchCallbackSender`
  that posts their signed status callbacks to `CALLBACK_BASE_URL` (failures logged at `warn`, not
  retried); an `ses` one is a `SesEmailProvider` over `createSesClient(settings)` (credentials from
  the SDK's default chain) and an `aws_sms` one an `AwsSmsProvider` over `createSmsClient(settings)`,
  both on the one `PostgresProviderIdempotencyStore` on the same pool, a store failure after a send
  logged at `warn`. It logs each provider's kind in `worker started`, checks
  the database, and drains the outbox:
  `PostgresMessageQueue.consume` (lease 60 s, idle poll 500 ms, 5 s before a thrown delivery is due
  again, `WORKER_MAX_IN_FLIGHT` at once) hands each claimed batch to `deliverMessages`, wired with the
  `PostgresDeliveryUnitOfWork`, the providers, the route plans, the `RedisBreakerStore` on its own
  Redis client (`CIRCUIT_BREAKER_*`), the `Bulkheads` of `PROVIDER_<NAME>_CONCURRENCY` with 200 ms
  before a turned-away message is due again, the system clock, the retry policy (`RETRY_*`) and
  `MESSAGE_TTL_SECONDS`; a breaker store that does not answer is logged at `warn`, and a delivery
  that fails on its own at `error`, its row due again after 5 s; a webhook skipped by the fan-out
  is counted on its `InProcessMetrics` and logged at `debug`, as in the API. Incidents are logged (`lost_lease` at `warn`, the others at
  `error`). It also runs `runMaintenance` at startup and every hour (a tick is skipped while a run is
  in flight, and only one instance of the fleet runs at a time) and logs each `maintenanceWarnings`
  line at `warn`. A second loop dispatches the webhook deliveries:
  `PostgresWebhookDeliveryQueue.consume` (lease 120 s, idle poll 500 ms, 5 s before a failed batch
  is due again, `WEBHOOK_MAX_IN_FLIGHT` at once) hands each claimed batch to
  `dispatchWebhookDeliveries`, wired with a `PostgresWebhookDispatchReader` on the same pool, an
  `HttpWebhookSender` (`WEBHOOK_TIMEOUT_MS`, `localhost` allowed to resolve to loopback only when
  `NODE_ENV` is `development`, as the API's guard), `hmacWebhookSignatures`, the system clock, the
  `InProcessMetrics` the fan-out counts on, the webhook retry policy (`WEBHOOK_RETRY_*`,
  `WEBHOOK_MAX_ATTEMPTS`), 60 s before a disabled webhook's delivery is due again and 5 s after one
  that threw, logged at `error`. Its incidents are logged as the drain's, and its stop summary at
  `info`. On `SIGINT` / `SIGTERM` it aborts both loops, each of which stops claiming, waits up to
  `WORKER_SHUTDOWN_DEADLINE_MS` for the work in flight and releases the rows of what has not
  finished; it waits for both, then for a maintenance run in flight, and only then closes the pool
  and quits its Redis client.
- Both close the pool and quit their Redis client on `SIGINT` and `SIGTERM`.
- `src/migrate.ts` opens one connection on `MIGRATION_DATABASE_URL`, and `src/create-account.ts` one
  on `DATABASE_URL`. `createPool` has no default size: every root states its own, so the connection
  budget below is the sum of what the roots say.

## Transactions

A use case that must write several things atomically asks for a **unit of work** port instead of
the repositories themselves. `SubmissionUnitOfWork` is the first:

```ts
interface SubmissionUnitOfWork {
  run<Result>(work: (scope: SubmissionScope) => Promise<Result>): Promise<Result>;
}
// SubmissionScope: { messages, idempotency, outbox, optOuts, batches, webhooks, webhookDeliveries },
// all bound to one transaction
```

- `run` opens a transaction, hands `work` a **scope** of repositories bound to it, commits when
  `work` resolves, and rolls back and rethrows when it throws. The use case never sees `BEGIN`,
  `COMMIT` or a connection, so the application still imports only the domain.
- `work` uses only the scope's repositories. A repository taken from elsewhere would run on another
  connection, outside the transaction.
- Work that needs no database (parsing, domain rules, hashing) runs **before** `run`, so the
  transaction stays short and holds its connection only for the statements.
- The PostgreSQL adapter (`src/infrastructure/postgres-submission-unit-of-work.ts`) checks out one
  client, runs `BEGIN ISOLATION LEVEL READ COMMITTED`, and builds the scope's repositories on that
  client: every PostgreSQL repository takes a `Queryable` (the pool or a transaction's client). A
  client whose `ROLLBACK` fails is destroyed instead of returned to the pool.
- The in-memory adapter (`test/support/in-memory-submission.ts`) stages the writes and applies them
  on success, and holds idempotency locks per run, so the unit tests see commit, rollback and a key
  in flight. Both run the same contract (`test/contract/submission-unit-of-work.contract.ts`).
- `submitMessage` and `submitBatch` share it. A batch writes through the `...Many` methods, whose
  PostgreSQL adapters send each column as an array and `INSERT ... SELECT FROM unnest(...)`, so a
  batch of 1000 messages is one statement per table (`messages`, `message_events`, `outbox`,
  `message_batches`, `idempotency_keys`), and takes every key with one `pg_try_advisory_xact_lock`
  statement.
- A new transactional use case declares its own unit of work port with the scope it needs, rather
  than widening this one. `DeliveryUnitOfWork` is the second, for `deliverMessages`: its scope loads
  the messages of a claimed batch with one `SELECT ... WHERE (id, created_at) IN (SELECT * FROM
  unnest(...)) ORDER BY id, created_at FOR UPDATE`, rebuilt with `Message.restore`, and saves them
  with one `UPDATE messages ... FROM unnest(...)` of their status, `attempts`, `last_provider` and
  `provider_message_id`, and one `INSERT INTO message_events ... SELECT FROM unnest(...)` of the
  events recorded since the load, each message's numbered after its own stored `max(seq)` through a
  join on the maximum per message. `load` and `save` do the same for one message. A batch runs two
  short transactions, one before and one after the provider calls, and never holds one during a
  call; the rows are locked in key order, so two workers holding overlapping batches wait for each
  other and never deadlock ([ADR 0015](adr/0015-claimed-batches-with-grouped-delivery-writes.md);
  `src/infrastructure/postgres-delivery-unit-of-work.ts`; the in-memory adapter is
  `test/support/in-memory-delivery.ts`; both run `test/contract/delivery-unit-of-work.contract.ts`).
  The provider callbacks (`receiveProviderCallback`) run in the same port: the scope's
  `loadByProviderMessage` finds the message by (`last_provider`, `provider_message_id`) with
  `ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, since that key has no partition column, and saves it
  as a delivery does; the API wires a `PostgresDeliveryUnitOfWork` on its own pool for them.
  Both PostgreSQL units of work open, commit and roll back through `runInTransaction`
  (`src/infrastructure/transaction.ts`).
- Both scopes, `SubmissionScope` and `DeliveryScope`, carry the webhook side of a status event
  (ADR 0017): `webhooks.liveOf(accountIds)` (`LiveWebhookReader`) reads every live webhook of the
  accounts, disabled ones included, with one `SELECT ... FROM webhooks WHERE account_id = ANY($1)
  AND deleted_at IS NULL ORDER BY id FOR SHARE` per call, and `webhookDeliveries.addMany(deliveries)`
  (`WebhookDeliveryWriter`) writes the deliveries with one `INSERT INTO webhook_deliveries ...
  SELECT FROM unnest(...)`, whatever their number; an empty list reads or writes nothing. `FOR SHARE`
  keeps the webhooks read from being deleted until the transaction ends, so a delete that follows
  sees the deliveries it wrote. Both are in `src/infrastructure/postgres-webhook-deliveries.ts`; the
  in-memory units of work read an `InMemoryWebhookRepository` and stage the deliveries until the run
  resolves. Both contracts prove the reader, the writer and the rollback.
- Every transaction that records a status event writes its deliveries through `writeWebhookDeliveries`
  (`webhook-fan-out.ts`), in that transaction, after the messages and their events: `submitMessage`
  and `submitBatch` (the `accepted` event, then `queued` or `rejected`), both transactions of
  `deliverMessages` (`sending`, then `sent`, `queued` for a retry or `failed`) and
  `receiveProviderCallback` (`delivered` or `failed`). An event and its deliveries commit or roll
  back together. Each transaction adds at most **two statements**, whatever the number of its
  messages, events and receivers: the `liveOf` read and the `addMany` write, and none when no message
  moved. `delivery.postgres.test.ts` counts them for a claimed batch of 1 and of 50, and
  `webhook-fan-out.postgres.test.ts` for a submitted batch of 1 and of 20 (ADR 0015).
- `PostgresWebhookRepository.delete` soft-deletes the webhook and cancels its `pending` deliveries
  (`status = 'cancelled'`, `reason = 'webhook_deleted'`) in one `runInTransaction`, the cancel only
  when the delete matched. The `UPDATE webhooks` waits for the fan-outs holding the row `FOR SHARE`,
  so the cancel also sees the deliveries they committed, and a later fan-out no longer finds the
  webhook; a delivery already settled keeps its status.

## Rate limits

```ts
interface RateLimiter {
  consume(key: string, cost: number, policy: RateLimit): Promise<RateLimitDecision>;
}
// RateLimitDecision: { allowed, remaining, resetSeconds, retryAfterSeconds }
// throws RateLimiterUnavailableError when the store does not answer
```

- A **token bucket** per key: at most `policy.burst` tokens, refilled at `policy.perSecond` a second;
  a new key starts full. The policy is the domain `RateLimit` of the account, read on every call.
  A consume takes all of `cost` or nothing; a refused one says when the same cost could pass (at
  least 1 s; a cost above the burst never passes).
- `RedisRateLimiter` (`src/infrastructure/redis-rate-limiter.ts`) runs the bucket as one Lua script
  on `rate_limit:<key>`, with Redis `TIME` as the clock every replica shares, by `EVALSHA` and, on
  `NOSCRIPT`, `EVAL`. Every Redis failure is a `RateLimiterUnavailableError` with the cause attached.
- `createRedis` (`src/infrastructure/redis.ts`) fails fast: 1 s to connect, 500 ms per reply, one
  reconnection of at most 500 ms per command, background reconnection with a 500 ms cap. Connection
  errors are logged, never thrown.
- `InMemoryRateLimiter` (`test/support/in-memory-rate-limiter.ts`) is the same arithmetic over an
  injected `Clock`; both run `test/contract/rate-limiter.contract.ts`.
- Why Redis, the script, the shared clock and failing open: [ADR 0006](adr/0006-distributed-rate-limits-in-redis-failing-open.md).

Enforced by `src/http/rate-limit.ts` on every authenticated route (under `/v1/`, not public), with
three hooks:

| Hook | Bucket | Cost | Policy |
| --- | --- | --- | --- |
| `onRequest`, added **before** the authentication hook | `ip:<request.ip>` | 1 | `IP_RATE_LIMIT_PER_SECOND` / `IP_RATE_LIMIT_BURST` |
| `preValidation` (body parsed, not yet validated) | `account:<account id>` | `body.messages.length` clamped to 1..`BATCH_MAX_ITEMS` when it is an array, 1 otherwise | the account's `rateLimit`, from the key lookup |
| `onSend` | the account's, when `preValidation` never ran (a body that did not parse) | 1 | the account's |

- A refusal is a 429 `rate_limited` with `Retry-After`. The `onSend` hook writes `RateLimit` and
  `RateLimit-Policy` from the account's decision on every response that has one, errors included.
- `request.ip` is the socket's address unless `TRUST_PROXY` is set, which hands Fastify's
  `trustProxy` the value and reads `X-Forwarded-For`.
- A `RateLimiterUnavailableError` is logged at `warn` and counted
  (`metrics.increment('rate_limiter_unavailable')`) once per request, and no other bucket is asked
  about that request. Then the request passes, without `RateLimit` headers, or, with
  `RATE_LIMIT_FAIL_CLOSED=true`, it is a 503 `rate_limiter_unavailable` with `Retry-After: 1`. Any
  other error of the limiter is a 500.
- The account's rate limit travels with the key lookup (`findActiveByHash` joins `accounts`) and is
  cached with it, so a changed limit applies once the cached entry expires.

## Circuit breakers

```ts
interface BreakerStore {
  read(plan: RoutePlan): Promise<ReadonlyMap<string, CircuitBreaker>>;   // closed when never recorded
  record(provider: string, outcome: 'success' | 'failure', now: Date): Promise<void>;
}
// both throw BreakerStoreUnavailableError when the store does not answer
```

- One breaker per provider, with the same `CircuitBreakerSettings` for all, from
  `CIRCUIT_BREAKER_FAILURE_THRESHOLD`, `CIRCUIT_BREAKER_WINDOW_MS` and `CIRCUIT_BREAKER_COOLDOWN_MS`.
  The time is the worker's clock, passed in; the state is the domain's `CircuitBreaker.stateAt`.
- `RedisBreakerStore` (`src/infrastructure/redis-breaker-store.ts`) keeps the domain's
  `BreakerMemory` as JSON in `circuit_breaker:<provider>`, never expiring. `read` is one `MGET` of the
  plan's keys; `record` is one Lua script, by `EVALSHA` and, on `NOSCRIPT`, `EVAL`, that applies the
  domain's `recordSuccess` / `recordFailure` atomically. A Redis failure, or a stored value that does
  not parse, is a `BreakerStoreUnavailableError`.
- `deliverMessages` reads the breakers of each channel once per batch, before `nextProvider`, and records `failure` for a
  `transient_error`, a `timeout` or a `send` that throws, `success` for `accepted` and
  `permanent_error`, and nothing for `rate_limited`. On a `BreakerStoreUnavailableError` it calls
  `onBreakersUnavailable` and goes on as if every breaker were closed.
- `InMemoryBreakerStore` (`test/support/in-memory-breaker-store.ts`) keeps domain breakers in a map;
  both run `test/contract/breaker-store.contract.ts`.
- Why Redis, the worker's clock and failing open: [ADR 0013](adr/0013-circuit-breakers-shared-in-redis-failing-open.md).

## Bulkheads

- Two limits bound a worker. `WORKER_MAX_IN_FLIGHT` is the drain's concurrency: the deliveries the
  worker handles at once, whatever their provider. `PROVIDER_<NAME>_CONCURRENCY` is the provider's
  bulkhead: the calls the worker may have in flight to it at once. Both are per worker, in memory.
- `deliverMessages` takes a slot (`Bulkheads.tryAcquire`) in its first transaction, for each delivery in the batch's order, once the provider
  is known and before the message moves to `sending`, or before it resumes a `sending` one. With no
  slot free, it saves nothing and answers `release` at `now + bulkheadRetryDelayMs`: the message
  waits in the queue, still `queued` with no attempt counted, and is not failed over to the next
  provider. The other providers' messages take the slots it leaves.
- The slot is given back once the call has answered or thrown and its outcome is recorded on the
  breaker, and in a `finally` on every other way out.
- Why per worker, why wait rather than fail over, and the defaults:
  [ADR 0008](adr/0008-bulkheads-per-provider.md).

## Backpressure

```ts
interface QueueStats {
  snapshot(): Promise<QueueSnapshot>;
}
// QueueSnapshot: { pending, oldestPendingAgeSeconds }; 0 and 0 for an empty outbox
```

- `PostgresQueueStats` (`src/infrastructure/postgres-queue-stats.ts`) runs
  `SELECT count(*), min(available_at) FROM outbox WHERE available_at <= now()`, leaving out the rows
  a live lease holds (`locked_until > now()`, since 010), served by the `outbox_available_at` index,
  and measures the age against the database's `now()`, so the clock of an API replica never skews it.
- A snapshot is reused for about 1 s (`SNAPSHOT_TTL_MS`, measured on the injected `Clock`), and the
  query in flight is what is cached, so a burst of submissions costs one query. A query that fails is
  forgotten, so the next request asks again.
- `InMemoryQueueStats` (`test/support/in-memory-queue-stats.ts`) measures an `InMemoryOutbox` on an
  injected clock; both run `test/contract/queue-stats.contract.ts`, the PostgreSQL run inside a
  transaction it rolls back.
- `src/http/backpressure.ts` adds a `preValidation` hook **after** the account limit, on `POST`
  routes under `/v1/` that need a key. When `oldestPendingAgeSeconds > MAX_QUEUE_LAG_SECONDS` it
  answers 503 `queue_lagging` with `Retry-After` (`QUEUE_LAGGING_RETRY_AFTER_SECONDS`, 10). The
  request was authenticated and counted, so the `onSend` hook still writes the `RateLimit` headers.
  `GET` routes never read the snapshot. When the snapshot cannot be read, the request passes and a
  `warn` line is logged: the readiness probe already reports the database.
- Until the drain lands, nothing removes outbox rows (TD-05 in [tech-debt.md](tech-debt.md)), so
  every queued submission stays due and the threshold is crossed once the oldest queued work is older
  than it.

## Configuration

`src/config.ts` is the single place that reads `process.env`, through `loadConfig()`, with a zod
schema. Every invalid variable is reported at once and stops the process at startup.

| Variable | Default | Rule |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://gateway:gateway@localhost:6432/gateway` (PgBouncer of the docker compose) | a `postgres://` or `postgresql://` URL; the API, the worker, maintenance and `account:create` connect here |
| `MIGRATION_DATABASE_URL` | `DATABASE_URL` when that is set, else `postgres://gateway:gateway@localhost:5432/gateway` (PostgreSQL of the docker compose) | a `postgres://` or `postgresql://` URL; `npm run migrate` connects here, and it must reach PostgreSQL directly, never PgBouncer in transaction mode |
| `API_DATABASE_POOL_SIZE` | `10` | integer ≥ 1; the most connections one API replica opens |
| `WORKER_DATABASE_POOL_SIZE` | `4` | integer ≥ 2; the most connections one worker opens: maintenance holds one for its lock and works on another, and the outbox drain and the webhook dispatcher share the rest |
| `NODE_ENV` | `production` | `development`, `test` or `production`; only `development` allows a webhook URL of `http://localhost`, every other environment takes `https` alone |
| `PORT` | `3000` | integer, 1 to 65535 |
| `LOG_LEVEL` | `info` | `trace`, `debug`, `info`, `warn`, `error`, `fatal` or `silent` |
| `API_KEY_CACHE_TTL_SECONDS` | `30` | integer ≥ 0; how long an API key lookup is reused, `0` turns the cache off |
| `REDIS_URL` | `redis://localhost:6379` (docker compose) | a `redis://` or `rediss://` URL, read by the client as it is, or `unix:///absolute/path[?db=N]`, parsed into `{ path, db }` (`db` an integer ≥ 0, default 0) |
| `RATE_LIMIT_FAIL_CLOSED` | `false` | a boolean (`true`/`false`, `1`/`0`, `yes`/`no`, `on`/`off`); `true` answers 503 instead of letting a request through while the rate limiter is unavailable |
| `IP_RATE_LIMIT_PER_SECOND` | `20` | integer ≥ 1; requests a second one client IP may make to the authenticated routes, sustained |
| `IP_RATE_LIMIT_BURST` | `40` | integer ≥ 1 and at least `IP_RATE_LIMIT_PER_SECOND`; the most such requests at once |
| `TRUST_PROXY` | `false` | a boolean, as above; `true` reads the client IP from `X-Forwarded-For` (Fastify's `trustProxy`), for a deployment behind a proxy that overwrites it |
| `MAX_QUEUE_LAG_SECONDS` | `60` | integer ≥ 1; how old, in seconds, the oldest due outbox row may get before `POST` routes under `/v1/` answer 503 `queue_lagging` |
| `MESSAGE_RETENTION_MONTHS` | `6` | integer ≥ 1; how many UTC months of `messages` and `message_events` are kept, the current one included; maintenance drops the monthly partitions before them |
| `PROVIDERS` | two simulated providers per channel | the providers, comma-separated; each reads `PROVIDER_<NAME>_KIND` and `_CONCURRENCY`, and then its kind's variables: a simulated one `_CHANNEL`, `_LATENCY`, `_RETRYABLE_RATE`, `_PERMANENT_RATE`, `_RATE_LIMIT_PER_SECOND`, `_SEED`, `_CALLBACK_DELIVERED_RATE`, `_CALLBACK_DELAY_MS` and `_CALLBACK_SECRET` (see [ADR 0003](adr/0003-simulated-providers.md#configuration-knobs) for each rule and default), an `ses` one `_CHANNEL`, `_REGION`, `_FROM_ADDRESS`, `_CONFIGURATION_SET` and `_TIMEOUT_MS`, an `aws_sms` one `_CHANNEL`, `_REGION`, `_ORIGINATION_IDENTITY`, `_MESSAGE_TYPE` and `_TIMEOUT_MS` |
| `PROVIDER_<NAME>_KIND` | `simulated` | `simulated`, `ses` or `aws_sms` ([ADR 0020](adr/0020-real-providers-on-aws.md)); any other value is refused as unknown. A variable of the other kind set on the provider is refused (`is not read by a <kind> provider`). `ProviderSettings` is a union on `kind` |
| `PROVIDER_<NAME>_CHANNEL` (`ses`) | `email` (a default provider's own channel) | an `ses` provider delivers `email` only; any other channel stops startup with `a ses provider delivers email only` |
| `PROVIDER_<NAME>_CHANNEL` (`aws_sms`) | `sms` (a default provider's own channel) | an `aws_sms` provider delivers `sms` only; any other channel stops startup with `an aws_sms provider delivers sms only` |
| `PROVIDER_<NAME>_REGION` | required for `ses` and `aws_sms` | an AWS region name (`eu-west-1`, `us-gov-west-1`): the SES or the AWS End User Messaging SMS endpoint |
| `PROVIDER_<NAME>_FROM_ADDRESS` | required for `ses` | an e-mail address, verified in SES: the sender of every e-mail |
| `PROVIDER_<NAME>_CONFIGURATION_SET` | unset (`null`) | letters, digits, `_` and `-`, 1 to 64: the SES configuration set every send names |
| `PROVIDER_<NAME>_ORIGINATION_IDENTITY` | required for `aws_sms` | letters, digits and `_:/+-`, 1 to 256: the phone number, sender id or pool the texts are sent from, or one of their ids or ARNs |
| `PROVIDER_<NAME>_MESSAGE_TYPE` | `transactional` | `transactional` or `promotional`, sent as the `MessageType` of every text of an `aws_sms` provider |
| `PROVIDER_<NAME>_TIMEOUT_MS` | `10000` | integer, 1 to 30000; the connection and the request timeout of the SES or SMS client, and, plus 5 s, how long a send's claim holds. The cap keeps a call well within the worker's 60 s lease. An `ses` or `aws_sms` provider takes its AWS credentials from the SDK's default chain only (environment, shared files, instance or task role); no variable holds an AWS key |
| `PROVIDER_<NAME>_CALLBACK_SECRET` | unset | simulated providers only (an `ses` or `aws_sms` provider has none: TD-20); at least 32 characters; the secret the provider signs its status callbacks with ([ADR 0014](adr/0014-provider-callbacks-signed-with-hmac-over-the-timestamp-and-raw-body.md)); a provider without one has every callback refused with 401, and its simulation in the worker does not call back. The error of a short one names the variable, never the value |
| `CALLBACK_BASE_URL` | `http://localhost:<PORT>` | `http://` or `https://`, a trailing slash dropped; read by the worker only: where its simulated providers send their status callbacks |
| `CALLBACK_TIMESTAMP_TOLERANCE_SECONDS` | `300` | integer ≥ 1; how far a provider callback's `X-Callback-Timestamp` may be from now, before or after, for the callback to be accepted |
| `PROVIDER_<NAME>_CONCURRENCY` | `8` | integer ≥ 1; the most calls one worker may have in flight to the provider, its bulkhead ([ADR 0008](adr/0008-bulkheads-per-provider.md)); at or above `WORKER_MAX_IN_FLIGHT` it never binds |
| `MESSAGE_TTL_SECONDS` | `86400` | integer ≥ 1; how long after it is due (its `scheduled_at`, else its `created_at`) a message may still be sent; after that, or after its own `expires_at` when that comes first, it fails as `expired` |
| `RETRY_BASE_DELAY_MS` | `1000` | integer ≥ 1; the cap on the delay before the first retry; each later cap doubles it, and the delay is drawn between 0 and the cap (full jitter) |
| `RETRY_MAX_DELAY_MS` | `300000` | integer ≥ 1 and at least `RETRY_BASE_DELAY_MS`; the cap on any retry delay |
| `RETRY_MAX_ATTEMPTS` | `5` | integer ≥ 1; the most attempts a message gets, the first one included; then it fails as `attempts_exhausted` |
| `WORKER_MAX_IN_FLIGHT` | `16` | integer ≥ 1; the deliveries one worker handles at once, whatever their provider: the drain's concurrency. `WORKER_CONCURRENCY`, its former name, is refused |
| `WORKER_SHUTDOWN_DEADLINE_MS` | `10000` | integer ≥ 0; how long a stopping worker waits for the deliveries in flight before it releases their outbox rows and closes its pool |
| `CIRCUIT_BREAKER_FAILURE_THRESHOLD` | `5` | integer ≥ 1; how many failed calls within the window open a provider's breaker |
| `CIRCUIT_BREAKER_WINDOW_MS` | `30000` | integer ≥ 1; how far back the failures that open a breaker are counted |
| `CIRCUIT_BREAKER_COOLDOWN_MS` | `30000` | integer ≥ 1; how long an open breaker refuses calls before it lets one probe through |
| `WEBHOOK_TIMEOUT_MS` | `10000` | integer ≥ 1; read by the worker: the most one webhook post may take, from connecting to the response's status line; past it the attempt is a `timeout`, retried |
| `WEBHOOK_MAX_ATTEMPTS` | `10` | integer ≥ 1; the most posts of one webhook delivery, the first one included; then it fails as `attempts_exhausted`. Retries also stop at the 24-hour deadline counted from the delivery's `created_at` (`expired`) |
| `WEBHOOK_RETRY_BASE_DELAY_MS` | `1000` | integer ≥ 1; the cap on the delay before a webhook delivery's first retry, doubled for each later one, the delay drawn between 0 and the cap; a parsable `Retry-After` replaces it |
| `WEBHOOK_RETRY_MAX_DELAY_MS` | `3600000` | integer ≥ 1 and at least `WEBHOOK_RETRY_BASE_DELAY_MS`; the cap on any webhook retry delay drawn from backoff |
| `WEBHOOK_MAX_IN_FLIGHT` | `16` | integer ≥ 1; the webhook posts one worker has in flight at once: the dispatcher's concurrency, apart from `WORKER_MAX_IN_FLIGHT` |
| `ROUTE_EMAIL`, `ROUTE_SMS`, `ROUTE_PUSH` | the channel's providers, in `PROVIDERS` order | the route plan of the channel; a provider that is not configured, or of another channel, stops the process at startup |

An empty variable counts as unset.

## Database

- Schema changes are files `migrations/NNN_description.sql`, applied by `npm run migrate`
  (`src/infrastructure/migrate.ts`) in name order, **each in its own transaction**, under a
  PostgreSQL **advisory lock** so two processes starting together never apply a file twice.
- Each applied file is recorded in `schema_migrations` in the same transaction as the file. The table
  is created by `001_init.sql` itself; before it exists, the runner treats every file as pending.
- A `.sql` file with another name shape is refused before anything runs. An applied migration is
  never edited; a change is a new file.
- The pool fails a checkout after 5 seconds, so `GET /health/ready` answers 503 promptly when the
  database is unreachable instead of hanging.

### Connection budget and PgBouncer

The API and the worker reach PostgreSQL through **PgBouncer in transaction mode** (`docker-compose.yml`,
`pgbouncer/pgbouncer.ini`, port 6432): a client holds a server connection only for the length of a
transaction, so many replicas share few PostgreSQL backends. `npm run migrate` connects to PostgreSQL
directly (`MIGRATION_DATABASE_URL`, port 5432).

Each process opens a pool of a fixed size:

| Process | Size | Through |
| --- | --- | --- |
| API replica | `API_DATABASE_POOL_SIZE` (10) | PgBouncer |
| worker | `WORKER_DATABASE_POOL_SIZE` (4): maintenance's lock, its work, then one for the outbox drain and one for the webhook dispatcher, which the heartbeat shares, so neither loop waits on the other while a maintenance run holds two. The dispatcher's claims are one statement each, its reader one, and a batch's verdicts one transaction of at most three statements, never held during the posts. The drain's claims are one statement each and a batch's verdicts at most two, one after the other, and a claimed batch holds a connection only for its two short delivery transactions, whatever its size, never during the provider calls, so the batches of `WORKER_MAX_IN_FLIGHT` deliveries share the pool and wait their turn for a connection rather than needing one each | PgBouncer |
| `npm run maintenance` | 2: one connection holds the lock in an open transaction, the other works | PgBouncer |
| `npm run account:create` | 1 | PgBouncer |
| `npm run migrate` | 1 | PostgreSQL directly |

The sizes must hold two inequalities:

```text
(API replicas × API_DATABASE_POOL_SIZE) + (workers × WORKER_DATABASE_POOL_SIZE)
  + maintenance (2) + account:create (1)                 ≤ PgBouncer default_pool_size

PgBouncer default_pool_size + reserve_pool_size + migrate (1)
  + any other direct session (psql, backups)             ≤ max_connections − superuser_reserved_connections − reserved_connections
```

The first keeps every client connection served without queuing in PgBouncer; the second keeps
PgBouncer's server pool within what PostgreSQL accepts. `default_pool_size` is per database and user
pair, so a second database or role behind the same PgBouncer counts its own pool on the right side
of the second line.

**Worked example** (the docker compose numbers): 2 API replicas × 10 + 2 workers × 4 + maintenance
2 + `account:create` 1 = **31 ≤ 40**, the `default_pool_size` in `pgbouncer.ini`. On the server
side, 40 + `reserve_pool_size` 0 + migrate 1 = **41 ≤ 97**, PostgreSQL's default `max_connections`
of 100 minus its 3 `superuser_reserved_connections` (PostgreSQL 16's `reserved_connections` is 0 by
default). Scaling the API to 4 replicas makes the left side 49, over 40: raise `default_pool_size`
to 50 (server side 51 ≤ 97), or lower `API_DATABASE_POOL_SIZE`.

**No session state on the pooled path.** Under transaction mode the server connection behind a
client may change between transactions, so code reached through `DATABASE_URL` never relies on the
session:

- no `SET` outside `SET LOCAL` (or `set_config(..., true)`, as the partition drop's `lock_timeout`);
- no session advisory locks: the idempotency keys, maintenance and `ensure_monthly_partition` take
  `pg_try_advisory_xact_lock` / `pg_advisory_xact_lock`, released with their transaction;
- no `LISTEN`, and no prepared statements by name (no query config with a `name`);
- `pgbouncer.ini` sets `max_prepared_statements = 0`, so one that appears fails in the tests.

The one exception is the migration runner, whose `pg_advisory_lock` spans many transactions; it is
why `npm run migrate` connects directly. `test/unit/infrastructure/session-state.test.ts` scans
`src/infrastructure/` for these patterns, and `test/integration/pgbouncer.test.ts` runs the
submission path, the idempotency keys and the maintenance lock through PgBouncer when
`PGBOUNCER_URL` is set.

| Table | Migration | Holds |
| --- | --- | --- |
| `accounts` | `002_accounts.sql` | `id` (1 to 128 characters), `name` (1 to 200 after trimming), `rate_limit_per_sec` > 0, `burst` ≥ `rate_limit_per_sec`, `created_at` |
| `api_keys` | `003_api_keys.sql` | `id`, `account_id` → `accounts`, `key_hash` (32 bytes, unique), `key_prefix`, `created_at`, `revoked_at` (≥ `created_at`); not indexed by `account_id` since `009_hot_query_indexes.sql`, which no query reads it by |
| `opt_outs` | `004_opt_outs.sql`, `008_opt_outs_primary_key.sql` | `id` (1 to 128 characters), `account_id` → `accounts`, `channel` (`email`, `sms`, `push`), `recipient` (normalised, 1 to 4096 characters, trimmed), `created_at`; primary key (`id`) since 008, unique (`account_id`, `channel`, `recipient`), indexed by (`account_id`, `channel`, `created_at`, `id`) |
| `messages` | `005_messages.sql`, `007_partition_messages_by_month.sql`, `009_hot_query_indexes.sql`, `011_message_provider_message_id.sql`, `012_messages_provider_message_index.sql`, `014_message_webhook_ids.sql`, `016_message_expires_at.sql` | `id` (1 to 128), `account_id` → `accounts`, `batch_id` (nullable, 1 to 128, no foreign key), `channel`, `recipient` (as in `opt_outs`), `content` and `metadata` (jsonb objects), `status` (the seven of `MessageStatus`), `attempts` ≥ 0, `last_provider`, `provider_message_id` (nullable, 1 to 256, the id the provider gave the accepted send, set with `sent` since 011), `webhook_ids` (nullable `text[]` of 1 to 10 ids, the webhooks the message names, without a foreign key, since 014; ADR 0017), `scheduled_at`, `expires_at` (nullable, when the message stops being worth sending, as submitted, since 016; `NULL` when the submission named none; ADR 0018), `created_at`; primary key (`id`, `created_at`), indexed by (`account_id`, `created_at DESC`, `id DESC`) and, for the messages of a batch since 009, by (`account_id`, `batch_id`, `created_at DESC`, `id DESC`) `WHERE batch_id IS NOT NULL`, and, for the provider callbacks since `012_messages_provider_message_index.sql`, by (`last_provider`, `provider_message_id`) `WHERE provider_message_id IS NOT NULL`; **partitioned by month** on `created_at` since 007 |
| `message_events` | `005_messages.sql`, `007_partition_messages_by_month.sql` | (`message_id`, `message_created_at`) → `messages`, `seq` ≥ 1, `type` (a status), `at`, `attempt` (null or ≥ 1), `provider`, `reason`; primary key (`message_id`, `message_created_at`, `seq`); **append-only**: a trigger refuses `UPDATE` and `DELETE`; **partitioned by month** on `message_created_at` since 007 |
| `outbox` | `005_messages.sql`, `010_outbox_claims.sql` | (`message_id`, `message_created_at`) → `messages` and primary key, `partition_key` (the account id, 1 to 128), `available_at` (indexed), `attempts` ≥ 0 (the deliveries tried), `locked_until` (the lease) and `claim_token` (uuid, the fencing token), both set or both null (`outbox_claim_complete`), since 010 |
| `idempotency_keys` | `005_messages.sql`, `006_message_batches.sql` | `account_id` → `accounts`, `namespace` (`message` or `batch`, default `message`, since 006), `key` (1 to 255), `resource_id` (the message or batch the key created; nullable, 1 to 128, since 006), `fingerprint`, `response_status` (100 to 599), `response_headers` (jsonb object), `response_body` (text, the exact bytes), `created_at` (indexed); primary key (`account_id`, `namespace`, `key`) |
| `message_batches` | `006_message_batches.sql` | `id` (1 to 128), `account_id` → `accounts`, `item_count` (1 to 1000), `accepted_count`, `replayed_count`, `rejected_count`, `invalid_count` (each ≥ 0, adding up to `item_count`), `results` (a jsonb array of `item_count` results), `created_at`; primary key (`id`, `created_at`), indexed by (`account_id`, `created_at`, `id`) |
| `webhooks` | `013_webhooks.sql` | `id` (1 to 128, primary key), `account_id` → `accounts`, `url` (1 to 2048, normalised), `events` (a non-empty `text[]`, or null for every event type), `enabled`, `secret`, `previous_secret` and `previous_secret_expires_at` (both set or both null: the overlap of a rotation), `version` ≥ 1 (the fence of conditional writes), `created_at`, `updated_at`, `deleted_at` (soft delete); indexed by (`account_id`, `created_at`, `id`) `WHERE deleted_at IS NULL`, which serves the list, the count under the limit of 10 live webhooks per account and the lookup by account. `PostgresWebhookRepository` takes a per-account `pg_advisory_xact_lock` before counting and inserting, so concurrent creates never pass the limit; a transaction lock, as a session lock would leak behind PgBouncer in transaction mode |
| `webhook_deliveries` | `015_webhook_deliveries.sql`, `018_webhook_delivery_manual_attempts.sql` | One row per status event and receiving webhook, written by the fan-out in the event's transaction, and its `pending` rows set to `cancelled` with the reason `webhook_deleted` when its webhook is deleted: `id` (1 to 128, primary key), `account_id`, `webhook_id` → `webhooks`, `event_id` (1 to 128, the same for every webhook of one event), `event_type` (`message.*`), `message_id` and `message_created_at` **without a foreign key** to the partitioned `messages`, so a month's partition can still be dropped, `payload` (`jsonb`, the snake_case body), `attempts` ≥ 0, `available_at`, `status` (`pending`, `delivered`, `failed` or `cancelled`, default `pending`), `last_status_code`, `reason`, `locked_until` and `claim_token` (both set or both null, as on the outbox since `010`), `attempt_limit` (nullable, ≥ 1, the highest attempt number a manual attempt allows; `NULL` means `WEBHOOK_MAX_ATTEMPTS`) and `deadline_at` (nullable, the deadline a manual attempt sets; `NULL` means `created_at` plus 24 hours), both since 018 ([ADR 0019](adr/0019-webhook-delivery-retries-classified-by-response-under-a-24-hour-deadline.md)), `created_at`, `updated_at`; indexed by (`available_at`) `WHERE status = 'pending'`, the dispatcher's drain, and by (`webhook_id`, `created_at`, `id`), which the cancel on delete reads and the API's list walks backwards, and since `020` by (`updated_at`) `WHERE status = 'delivered'`, which maintenance walks to delete the deliveries delivered more than 30 days ago. Not partitioned: its rows go by age one by one ([ADR 0011](adr/0011-monthly-partitions-and-retention-by-dropping-partitions.md)) |
| `webhook_delivery_attempts` | `017_webhook_delivery_attempts.sql` | One row per post of a webhook delivery, written in the transaction that settles or requeues it and only when that claim held: `delivery_id` → `webhook_deliveries`, `attempt` ≥ 1 (the delivery's `attempts` once this one is counted), primary key (`delivery_id`, `attempt`), `at`, `status_code` (null when no answer arrived), `reason` (null on success, else `http_<code>`, `timeout`, `connection_error` or `blocked_address`, [ADR 0019](adr/0019-webhook-delivery-retries-classified-by-response-under-a-24-hour-deadline.md)), `duration_ms` ≥ 0. No index for the 24-hour deadline: the dispatcher reads `created_at` from the row it claimed. Not partitioned: its rows are deleted with their delivery, by the primary key |
| `provider_idempotency_keys` | `019_provider_idempotency_keys.sql` | One row per send to a real provider, by provider and idempotency key (#142, plan on #128): `provider` (a configured provider name), `idempotency_key` (1 to 255, `messageId:attempt`), primary key (`provider`, `idempotency_key`), `status` (`claimed`, `accepted` or `permanent_error`), `provider_message_id` (1 to 256, set only when `accepted`) and `reason` (1 to 256, set only when `permanent_error`), `claimed_at` and `claim_expires_at` (later than `claimed_at`). Written by `PostgresProviderIdempotencyStore` outside any delivery transaction, one statement per operation: `claim` inserts the row, or takes over a claim expired at its time, in one `INSERT … ON CONFLICT DO UPDATE … WHERE`, so of two concurrent claims exactly one wins, and otherwise reports the claim `in_flight` or the `settled` answer to replay; `settle` and `release` (a delete) act only while the row is still `claimed` at the caller's `claimed_at`, the fence of a claim taken over. No other index: every statement reads one row by its key. `IdempotentSend` claims, settles and releases its rows around each call of a real provider ([Real providers](#real-providers)); the worker builds one store on its pool for every `PROVIDER_<NAME>_KIND=ses` and `aws_sms` provider ([ADR 0020](adr/0020-real-providers-on-aws.md)), and nothing expires its rows yet (TD-19) |

`accounts` and `api_keys` are small, so they keep a plain primary key and are not partitioned.
`messages` and `message_events` are partitioned by month (below). `outbox` and `message_batches`
keep the message's `created_at` in their primary key, but are not partitioned: the outbox is a
queue, and `message_batches` is TD-12. `opt_outs`, `idempotency_keys` and `provider_idempotency_keys` are state that expires row
by row, so they stay plain tables; `webhooks` holds at most 10 live rows per account, so it stays one too ([ADR 0011](adr/0011-monthly-partitions-and-retention-by-dropping-partitions.md)).
Ids are server-generated UUIDs stored as `text`.

### Outbox claims

`PostgresMessageQueue` drains the outbox under leases, at least once
([ADR 0007](adr/0007-at-least-once-delivery-with-idempotent-processing.md)); `src/worker.ts` runs it
with `deliverMessages` as the batch handler (see [data-flow.md](data-flow.md), "Today: the worker").
The loop itself, `consumeLeases` in `src/infrastructure/lease-consumer.ts`, is shared by every adapter
over a `LeaseStore` (`claim`, `settle`). It is generic over the claimed row and the verdict
(`LeaseStore<Claim, Verdict>`, `consumeLeases<Claim, Verdict>`), and each queue gives it its
`LeaseVerdicts`: the verdict that releases a row, the one a failed batch gets, and the count of the
`ConsumeSummary` each verdict adds to (`DELIVERY_VERDICTS` for the outbox,
`WEBHOOK_DELIVERY_VERDICTS` for the [webhook deliveries](#webhook-delivery-claims)).

- **Claim**: one autocommitted `UPDATE outbox ... FROM (SELECT ... ORDER BY available_at LIMIT n FOR
  UPDATE SKIP LOCKED)` takes up to as many due rows as the consumer has free slots, those whose
  `available_at` and whose lease, if any, are past, through `outbox_available_at`. It sets
  `locked_until` to now plus the lease and a new `claim_token`. Now and the lease come from the
  injected `Clock`.
- **Claimed batch**: the rows of one claim reach the handler as one batch, in one call, and its
  verdicts come back in the same order. The batch holds its slots until the handler returns. A
  handler that throws, or answers with a result of the wrong length, has every row of the batch
  retried after `failureRetryDelayMs`, with one `handler_failed` incident per row.
- **Verdicts**, settled together for the whole batch in at most two statements whatever its size,
  each joined to `unnest(...)` of the keys and claim tokens and fenced by `claim_token`: one
  `DELETE ... USING unnest(...) ... RETURNING` removes the acked rows; one `UPDATE ... FROM unnest(...)
  ... RETURNING` clears the claim of the others, adding one to `attempts` for `retry_later` and none
  for `release`, and sets `available_at` to the verdict's time, or leaves it when a `release` has
  none. A row the statements do not return is a lost lease, counted and reported row by row; the
  rest of the batch applies.
- **Shutdown**: a batch still running at the deadline is released whole, and its late verdicts are
  ignored.
- **Status before ack**: `deliverMessages` commits both of its transactions before it returns the
  verdicts, so the settle runs after them. A crash between the two leaves the rows leased, and they
  are delivered again once the lease ends: a `sent` or final message is acknowledged without a call,
  and no event is written twice.
- **Statements per batch**, whatever its size N: the claim, at most two `UPDATE messages` and two
  `INSERT INTO message_events` (one of each per delivery transaction), at most two reads of the live
  webhooks and two `INSERT INTO webhook_deliveries` (one of each per delivery transaction in which a
  message moved), and the two settle statements above ([ADR 0015](adr/0015-claimed-batches-with-grouped-delivery-writes.md)).
- No statement spans another, so the drain is safe through PgBouncer in transaction mode and holds
  a pool connection only while a statement runs.
- `PostgresQueueStats`, and so the backpressure, counts only the due rows no live lease holds.
- The consume loop, its concurrency and its graceful stop are in `src/infrastructure/lease-consumer.ts`,
  shared with the in-memory adapter of `test/support/`; idle polls and the shutdown deadline wait on
  the `Timer` port.

### Webhook delivery claims

`PostgresWebhookDeliveryQueue` (`src/infrastructure/postgres-webhook-delivery-queue.ts`) is a
`LeaseStore` over `webhook_deliveries`, run by the same loop, at least once (ADR 0007). The worker
consumes it with `dispatchWebhookDeliveries`, in a loop of its own beside the outbox's drain
([ADR 0019](adr/0019-webhook-delivery-retries-classified-by-response-under-a-24-hour-deadline.md)).

- **Claim**: one autocommitted `UPDATE webhook_deliveries ... FROM (SELECT ... WHERE status =
  'pending' AND available_at <= now AND (locked_until IS NULL OR locked_until <= now) ORDER BY
  available_at LIMIT n FOR UPDATE SKIP LOCKED)`, through `webhook_deliveries_pending_available_at`,
  under `gen_random_uuid()` tokens; safe through PgBouncer in transaction mode.
- **Settle**: one short transaction (`runInTransaction`) of at most three statements whatever the
  batch's size, each over `unnest(...)` arrays and fenced by `claim_token` and `status = 'pending'`:
  one `UPDATE` for the `settle` verdicts (status, `last_status_code`, `reason`, cleared claim,
  `attempts` + 1 when an attempt is recorded), one `UPDATE` for `retry_later` (due at its time,
  `attempts` + 1, last status code and reason) and `release` (due at its time or as it was, nothing
  else), and one `INSERT INTO webhook_delivery_attempts` of the attempts of the rows the updates
  returned. A lost claim therefore never records an attempt.
- **Cancelled while claimed**: a row a webhook delete set to `cancelled` fails the `status =
  'pending'` fence, so its verdict is a lost lease and the row stays `cancelled`.
- **Failed batch**: a handler that throws, or answers with the wrong length, has every row released
  to be due after `failureRetryDelayMs`, recording no attempt; `settle` counts as `acked` in the summary.
- The in-memory adapter is `test/support/in-memory-webhook-delivery-queue.ts`, over the rows of
  `InMemoryWebhookDeliveries`; one contract suite, `test/contract/webhook-delivery-queue.contract.ts`,
  runs on both.

### Webhook delivery reads

`PostgresWebhookDeliveryRepository` (`src/infrastructure/postgres-webhook-delivery-repository.ts`)
is the API's side of `webhook_deliveries`, in plain SQL ([ADR 0012](adr/0012-postgresql-through-pg-and-plain-sql-without-an-orm.md)),
every statement autocommitted on the pool and scoped by `account_id` and `webhook_id`.

- **List**: one `SELECT ... WHERE account_id = $1 AND webhook_id = $2`, an optional `status` and
  `event_type` and the cursor `(created_at, id) < ($5, $6)`, each turned off by a `NULL` parameter,
  `ORDER BY created_at DESC, id DESC LIMIT n`. It walks `webhook_deliveries_webhook_created`
  backwards; a status or event filter is checked on the rows the walk reads, as no index holds
  them, so a filter that matches few of a webhook's deliveries scans many to fill a page.
- **Find**: the row by id, account and webhook, then its `webhook_delivery_attempts` `ORDER BY
  attempt`. Attempts are only appended, so a settle between the two reads can add one the row does
  not count yet, never remove one.
- **Requeue**: one `UPDATE ... SET status = 'pending', available_at = now, attempt_limit,
  deadline_at, updated_at = now WHERE id AND account_id AND webhook_id AND status = 'failed' AND
  EXISTS (the live webhook) RETURNING ...`, then the read of the attempts; `last_status_code`,
  `reason` and `attempts` stay. The status fence makes two concurrent requeues of one delivery
  succeed once. A webhook deleted after the check leaves a `pending` delivery that the dispatcher
  cancels as `webhook_deleted` when it claims it.
- The in-memory adapter is `test/support/in-memory-webhook-delivery-repository.ts`, over the rows
  and attempts of `InMemoryWebhookDeliveries` and the webhooks of `InMemoryWebhookRepository`; one
  contract suite, `test/contract/webhook-delivery-repository.contract.ts`, runs on both.

### Partitions

- `messages` is `PARTITION BY RANGE (created_at)` and `message_events` is
  `PARTITION BY RANGE (message_created_at)`, one partition per UTC month, named `<table>_YYYY_MM`
  (`messages_2026_12` holds `[2026-12-01 00:00 UTC, 2027-01-01 00:00 UTC)`), plus
  `<table>_default`, where a row whose month has no partition lands instead of failing the insert.
- The keys, CHECKs, foreign keys, the `messages_account_created` and
  `messages_account_batch_created` indexes and the append-only trigger are declared on the parents,
  so every partition gets them, the ones created later included. A key violation names the
  partition's index (`messages_2026_12_pkey`).
- `ensure_monthly_partition(parent regclass, month date)` creates one month's partition and answers
  `created`, `exists` or `blocked` (the default partition already holds rows of that month: nothing
  is done, and a `WARNING` is raised instead of an error). `PostgresDatabaseMaintenance` calls it
  once per table and month, one autocommitted statement each.
- `007_partition_messages_by_month.sql` created the months from the oldest one with rows through the
  current month + 3; maintenance keeps the current month + 3 ahead. The worker runs it every hour;
  `npm run maintenance` runs the same thing once.
- Retention keeps the `MESSAGE_RETENTION_MONTHS` most recent UTC months, the current one included.
  For each older month, oldest first: a month with `outbox` rows is `referenced` and kept whole;
  otherwise `message_events_YYYY_MM`, then `messages_YYYY_MM`, are each detached and dropped in their
  own transaction under a 5 s `lock_timeout`. A `DETACH` that still finds referencing rows is
  `referenced`, one whose lock is not granted in time is `locked`, and either keeps the rest of the
  month for the next run. Default partitions are never dropped, and nothing is deleted row by row.
- Idempotency keys older than 24 hours are deleted in batches of 1000
  (`DELETE ... WHERE ctid IN (SELECT ctid ... ORDER BY created_at LIMIT n)`, looped until a batch
  comes back short), through `idempotency_keys_created_at`.
- Webhook deliveries delivered more than 30 days ago are deleted with their attempts, in batches of
  1000: one statement per batch picks the oldest delivered rows through the partial
  `webhook_deliveries_delivered_updated_at` (`020`), deletes their `webhook_delivery_attempts` in a
  sibling CTE and then the deliveries, both by primary key, looped until a batch comes back short. A
  delivered row is final, so its `updated_at` is when it was delivered. Pending, failed and cancelled
  deliveries are kept whatever their age, and `webhooks` is never trimmed.
- A run holds `pg_try_advisory_xact_lock` in a transaction left open on its own connection: one
  instance runs, the others skip at once. Being transaction-scoped, the lock goes with the transaction,
  and PgBouncer in transaction mode keeps it on one server connection. Why, and what stays
  unpartitioned: [ADR 0011](adr/0011-monthly-partitions-and-retention-by-dropping-partitions.md).

## Health

- `GET /health/live` answers 200 `{"status":"ok"}` whenever the process answers. It checks no
  dependency, so an outage of the database never makes an orchestrator restart every replica.
- `GET /health/ready` runs every probe at once, on every request: 200
  `{"status":"ok","checks":{"database":"up"}}` when all answer, 503
  `{"status":"unavailable","checks":{"database":"down","redis":"up"}}` when one does not. The probes
  are `database` (`SELECT 1` through the pool) and `redis` (`PING`). A probe's error goes to the log,
  never into the response. Readiness reports a Redis outage even though submissions fail open
  ([ADR 0006](adr/0006-distributed-rate-limits-in-redis-failing-open.md), "Consequences").
- Both replace `GET /health`, which no longer exists.
