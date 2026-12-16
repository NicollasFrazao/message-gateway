---
type: doc
name: glossary
description: Domain vocabulary and the only abbreviations allowed in names
category: glossary
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Glossary

Use these words in code, tests, logs and docs, with these meanings.

| Term | Meaning |
| --- | --- |
| **message** | One piece of content for one recipient on one channel, submitted by a client. `Message` in `src/domain/message.ts`, created only by `Message.create`, which validates everything. |
| **status** | Where a message is in its delivery: `accepted`, `queued`, `sending`, `sent`, `delivered`, or one of the final `failed` and `rejected`. Changed only by the transition methods ([ADR 0004](adr/0004-delivery-state-machine-with-recorded-events.md)). |
| **message event** | The record of one status change: type (the status entered), at, attempt, provider, reason. |
| **channel** | How a message travels: `email`, `sms` or `push`. Each has its own recipient type and content rules. |
| **recipient** | The address a message goes to on its channel: an `EmailAddress`, a `PhoneNumber` (E.164) or a `DeviceToken`, each parsed and normalised. |
| **segment** | One SMS on the air: 160 GSM-7 characters or 70 UCS-2 code units alone, 153 or 67 when concatenated. |
| **account** | The client that submits messages; rate limits and webhooks are per account. `Account` in `src/domain/account.ts`: an id, a name and a rate limit (`perSecond`, `burst`), stored in `accounts`. |
| **API key** | The secret an account authenticates with, sent as `Authorization: Bearer mgw_...`. Only its SHA-256 and its first 12 characters are stored (`api_keys`); it is shown once, at creation, and can be revoked. |
| **revocation lag** | How long a revoked API key keeps working: up to `API_KEY_CACHE_TTL_SECONDS`, the time a lookup stays cached. |
| **problem details** | The body of every error response (RFC 9457, `application/problem+json`), with a stable `code` and the `request_id`. |
| **request id** | The id of one HTTP request: the client's valid `X-Request-Id`, or a new UUID; echoed in the response and in problem bodies. |
| **submission** | Accepting a message: validated, stored with its outbox record, and acknowledged. |
| **idempotency key** | The client-chosen key that makes a retried submission return the first one's result. |
| **batch** | Up to 1000 messages submitted in one request (`POST /v1/message-batches`), each with its own outcome: `accepted`, `rejected`, `replayed` or `invalid`. `MessageBatch` in `src/domain/message-batch.ts`, stored in `message_batches`; its messages carry its id as `batch_id`. |
| **fingerprint** | A stable hash of a submission's normalised channel, recipient, content, schedule and metadata, which tells a repeated idempotency key with the same body from one with another. |
| **outbox** | The table of work still to do (a message to send, a webhook to deliver), written in the same transaction as the message it belongs to and drained by the worker. |
| **worker** | The process that drains the outbox: claims due records and delivers them. |
| **lease** | How long a claimed outbox record belongs to the consumer that claimed it (`outbox.locked_until`); past it, another consumer may claim the record again. |
| **claim token** | The fencing token of one claim (`outbox.claim_token`): an ack, a retry or a release applies only while the record still carries it, so a consumer that lost its lease changes nothing. |
| **claimed batch** | The outbox records of one claim, handed to the drain's handler in one call, delivered with one transaction before its provider calls and one after ([ADR 0015](adr/0015-claimed-batches-with-grouped-delivery-writes.md)), and settled together, each verdict still fenced by its own record's claim token. Not a submission **batch**: its size is the drain's free slots, and it lives only until its verdicts are settled. |
| **verdict** | What a delivery handler decides about a claimed record: `ack` (done, removed), `retry_later` (due again at a time, one more attempt) or `release` (due again at once, no attempt counted). `DeliveryVerdict` in `src/application/ports.ts`. |
| **provider** | A service that delivers messages on a channel; here, a simulated adapter behind one port. |
| **attempt** | One call to a provider for one message, numbered from 1, with its result: `accepted`, `retryable` (a transient error or a timeout) or `permanent`. |
| **route plan** | The providers of one channel, in the order they are tried. |
| **retry** | A new attempt after a retryable result, scheduled with backoff, while attempts remain and before the message's deadline (`expiresAt`). |
| **deadline** | When a message stops being worth sending: its own `expires_at` or `MESSAGE_TTL_SECONDS` after it is due (`scheduled_at`, else `created_at`), whichever comes first; past it, the message fails as `expired`. The API answers it as the message's `expires_at` (ADR 0018). |
| **redelivery** | A claimed record whose message was already handled, because a worker crashed before its ack or lost its lease; `deliverMessages` acknowledges it without calling a provider, or resumes the attempt left `sending` with the same idempotency key (`messageId:attempt`). |
| **backoff** | The growing delay between retries: exponential, with full jitter (drawn between 0 and the cap). |
| **failover** | Sending through another provider of the route plan when the one just tried failed or its breaker is open. |
| **bulkhead** | Per-provider limit on the calls one worker has in flight to that provider (`PROVIDER_<NAME>_CONCURRENCY`), under the worker's global in-flight limit (`WORKER_MAX_IN_FLIGHT`); a provider at its limit makes its messages wait in the queue ([ADR 0008](adr/0008-bulkheads-per-provider.md)). |
| **circuit breaker** (breaker) | Per-provider guard: `closed` until `failureThreshold` failures within `windowMs`, then `open` (no calls) for `cooldownMs`, then `half_open` (one probe decides: success closes it, failure opens it again). |
| **opt-out** | A recipient's request to receive nothing more; checked before sending. |
| **rate limit** | The most messages an account may submit in a period. |
| **status webhook** | An HTTP call to the account's endpoint when a message changes status, signed so it can be verified. |
| **webhook** | An endpoint an account registers at `/v1/webhooks` to receive status webhooks: a URL, the event types it receives (`null` for all), whether it is enabled, a signing secret and a `version`. `Webhook` in `src/domain/webhook.ts`; at most 10 live per account. |
| **event type** | What a webhook subscribes to: `message.<status>`, one per message status (`WEBHOOK_EVENT_TYPES`). |
| **secret rotation** | Replacing a webhook's signing secret (`POST /v1/webhooks/{id}/secret-rotations`); the replaced one keeps signing for 24 hours, the **overlap**. |
| **destination guard** | The check that a webhook URL's host is not, and does not resolve to, a private or reserved address (`WebhookDestinationGuard`). |
| **migration** | A file `migrations/NNN_description.sql`, applied once and recorded in `schema_migrations`. |
| **composition root** | `src/api.ts` or `src/worker.ts`: the only modules that wire infrastructure into the other layers. |
| **probe** | A cheap check that a dependency answers; `GET /health/ready` runs one per dependency (`database` and `redis`). |

## Abbreviations allowed in names

`id`, `db`, `tx` (a transaction), `http`, `url`, `sql`, `uuid`, `json`, `sms`, `api`, `ms` (as a
unit suffix: `CONNECTION_TIMEOUT_MS`), `ctx` (a per-file test context). Anything else is spelled out.
