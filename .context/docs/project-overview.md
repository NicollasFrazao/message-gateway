---
type: doc
name: project-overview
description: What the service does, for whom, what it deliberately leaves out, and the delivery phases
category: overview
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Project overview

`message-gateway` is an HTTP service that accepts messages for several channels (e-mail, SMS, push)
and delivers them through pluggable providers. A client submits a message once, with an idempotency
key; the gateway stores it together with an outbox record in one transaction, and workers drain the
outbox, call a provider, retry with backoff, fail over to another provider when one is unhealthy, and
report each status change to the client through a signed webhook.

It is a portfolio project: small on purpose, with the weight on delivery guarantees under retries,
crashes and provider failures rather than on the number of channels or integrations.

## Failure modes it exists to prevent

| Failure | Prevented by |
| --- | --- |
| A retried submission sends the message twice | idempotent submission (a key claimed in the submission's transaction) |
| A message accepted but never sent because the process died | transactional outbox in PostgreSQL ([ADR 0002](adr/0002-transactional-outbox-in-postgresql.md)) |
| A provider outage stops all delivery | retries with backoff, failover between providers guarded by circuit breakers, a bulkhead per provider so a slow one cannot take every worker slot |
| Messages to a recipient who opted out | an opt-out list checked before sending |
| One account starving the others | per-account rate limits |
| A client trusting a forged status update | signed status webhooks |

## Stack

Node.js 22, TypeScript 5.9 (strict), Fastify 5, zod 4, `pg` 8 and plain SQL, no ORM ([ADR 0012](adr/0012-postgresql-through-pg-and-plain-sql-without-an-orm.md)), PostgreSQL 16, `ioredis` 6 and Redis 7 (rate limits), Vitest 5.

## Interfaces

HTTP only, following [api-conventions.md](api-conventions.md). Today: `GET /health/live`,
`GET /health/ready`, `GET /v1/openapi.json` and `GET /v1/account`, authenticated with an API key per
account created by `npm run account:create`.
The message endpoints arrive with their phases; each one is documented in the repository `README.md`
when it lands.

## Delivery phases

The plan is the issue tracker: the umbrella issue #1 lists the phases. The first phase (this
foundation) gives the repository its toolchain, CI, migrations, API skeleton and this context base;
every later phase adds one capability on top of it.

## Out of scope

Real provider integrations (providers are simulated, [ADR 0003](adr/0003-simulated-providers.md)),
a message broker ([ADR 0002](adr/0002-transactional-outbox-in-postgresql.md)), message templates
and localization, packaging (the service runs from source with `tsx`). These are recorded in [tech-debt.md](tech-debt.md) so they are decisions,
not accidents.
