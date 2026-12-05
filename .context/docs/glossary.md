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
| **message** | One piece of content for one recipient on one channel, submitted by a client. |
| **channel** | How a message travels: `email`, `sms` or `push`. |
| **recipient** | The address a message goes to on its channel: an e-mail address, a phone number, a device token. |
| **account** | The client that submits messages; rate limits and webhooks are per account. |
| **submission** | Accepting a message: validated, stored with its outbox record, and acknowledged. |
| **idempotency key** | The client-chosen key that makes a retried submission return the first one's result. |
| **outbox** | The table of work still to do, written in the same transaction as the message it belongs to. |
| **worker** | The process that drains the outbox: claims due records and delivers them. |
| **provider** | A service that delivers messages on a channel; here, a simulated adapter behind one port. |
| **attempt** | One call to a provider for one message, with its result. |
| **retry** | A new attempt after a transient failure, scheduled with backoff. |
| **backoff** | The growing delay between retries. |
| **failover** | Sending through another provider of the same channel when one is unhealthy. |
| **circuit breaker** | Per-provider guard that stops calling a provider after repeated failures, and probes it again later. |
| **opt-out** | A recipient's request to receive nothing more; checked before sending. |
| **rate limit** | The most messages an account may submit in a period. |
| **status webhook** | An HTTP call to the account's endpoint when a message changes status, signed so it can be verified. |
| **migration** | A file `migrations/NNN_description.sql`, applied once and recorded in `schema_migrations`. |
| **composition root** | `src/api.ts` or `src/worker.ts`: the only modules that wire infrastructure into the other layers. |
| **probe** | A cheap check that a dependency answers; `GET /health` probes the database. |

## Abbreviations allowed in names

`id`, `db`, `tx` (a transaction), `http`, `url`, `sql`, `uuid`, `json`, `sms`, `api`, `ms` (as a
unit suffix: `CONNECTION_TIMEOUT_MS`), `ctx` (a per-file test context). Anything else is spelled out.
