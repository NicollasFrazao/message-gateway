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

## Today: any request

```
HTTP request
  -> genReqId                  X-Request-Id when valid, a new UUID otherwise
  -> onRequest: Accept         no JSON media range -> 406
  -> onRequest: auth           routes under /v1/ (not the document): Bearer key -> Authenticator
                               (SHA-256, TTL cache, api_keys) -> account id on the request, or 401
  -> body parser               application/json only -> 415; bad JSON -> 400
  -> validator compiler        snake_case keys only, strict zod schema, camelCase out -> or 422 + errors[].pointer
  -> handler                   use case through its ports; returns { status, body } in camelCase
  -> serializer compiler       strict zod parse, snake_case out
  -> onSend                    X-Request-Id echoed
  any thrown error             -> problem details (DomainError 422, ApplicationError by code, else 500)
```

## Today: `GET /v1/account`

```
auth hook -> account id -> getAccount(accounts, id) -> SELECT ... FROM accounts WHERE id = $1
  -> 200 {"id","name","rate_limit_per_second","burst"}       (404 not_found if the row is gone)
```

## Today: `GET /health/ready`

```
probes (database: pingDatabase(pool), handed in by src/api.ts), all at once
  -> pool.query('SELECT 1')    a checkout waits at most 5 s for a connection
       all answer              -> 200 {"status":"ok","checks":{"database":"up"}}
       one throws or times out -> error logged; 503 {"status":"unavailable","checks":{"database":"down"}}
```

## Today: `npm run account:create -- --name <name>`

```
src/create-account.ts -> parseArgs -> loadConfig() -> createPool(DATABASE_URL, 1) -> createAccount
  Account.create (domain rules) -> INSERT INTO accounts
  key = mgw_ + base64url(32 random bytes) -> INSERT INTO api_keys (sha256(key), first 12 characters)
  print the account id and the key, once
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
