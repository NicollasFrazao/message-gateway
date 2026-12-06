---
type: doc
name: data-flow
description: A request through the API today, and the message path the delivery phases build
category: data-flow
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Data flow

## Today: `GET /health`

```
HTTP request
  -> src/http/app.ts           route /health
  -> probeDatabase()           handed in by src/api.ts: pingDatabase(pool)
  -> pool.query('SELECT 1')    a checkout waits at most 5 s for a connection
       answers                 -> 200 {"status":"ok","database":"up"}
       throws or times out     -> error logged; 503 {"status":"unavailable","database":"down"}
```

## Today: `npm run migrate`

```
src/migrate.ts -> loadConfig() -> createPool(DATABASE_URL, 1) -> migrate(pool)
  pg_advisory_lock
  pending = files in migrations/ (NNN_description.sql, name order) - rows of schema_migrations
  for each pending file: BEGIN; <file>; INSERT INTO schema_migrations; COMMIT   (ROLLBACK and stop on error)
  pg_advisory_unlock
```

## The message path the phases build

The target design, recorded here so each phase fits into it; the details land with the phases
(umbrella issue #1).

```
POST (submit a message, Idempotency-Key)
  -> API: validate, check opt-out and rate limit
  -> one transaction: claim the idempotency key, INSERT the message, INSERT its outbox record
  -> 202 with the message id
worker (any number of replicas)
  -> claim due outbox records (SELECT ... FOR UPDATE SKIP LOCKED)
  -> pick a provider whose circuit breaker is closed; call it
       success          -> message sent, status webhook queued
       transient error  -> retry later with backoff; repeated failures open the breaker -> failover
       permanent error  -> message failed, status webhook queued
  -> deliver status webhooks, signed, with their own retries
```

PostgreSQL carries both the state and the queue ([ADR 0002](adr/0002-transactional-outbox-in-postgresql.md));
the providers are simulated adapters behind one port ([ADR 0003](adr/0003-simulated-providers.md)).

## External integrations

None today. PostgreSQL is the only dependency; the providers will be in-process simulations.
