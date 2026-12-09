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
  -> onRequest: IP limit       routes under /v1/ (not the document): 1 token from ip:<request.ip>
                               -> 429 + Retry-After, before any key lookup
  -> onRequest: auth           same routes: Bearer key -> Authenticator (SHA-256, TTL cache,
                               api_keys JOIN accounts) -> account id and rate limit, or 401
  -> body parser               application/json only -> 415; bad JSON -> 400
  -> preValidation: account    cost 1, or one per batch message -> account:<id> with the account's
                               rate limit -> 429 + Retry-After
                               (limiter down: pass and warn, or 503 when RATE_LIMIT_FAIL_CLOSED)
  -> preValidation: lag        POST under /v1/ only: QueueStats snapshot (cached ~1 s, one query on
                               outbox WHERE available_at <= now()); oldest due row older than
                               MAX_QUEUE_LAG_SECONDS -> 503 queue_lagging + Retry-After
                               (snapshot unreadable: pass and warn)
  -> validator compiler        snake_case keys only, strict zod schema, camelCase out -> or 422 + errors[].pointer
  -> handler                   use case through its ports; returns { status, body } in camelCase
  -> serializer compiler       strict zod parse, snake_case out
  -> onSend                    X-Request-Id echoed; RateLimit and RateLimit-Policy from the
                               account's decision, errors included
  any thrown error             -> problem details (DomainError 422, ApplicationError by code, else 500)
```

## Today: `GET /v1/account`

```
auth hook -> account id -> getAccount(accounts, id) -> SELECT ... FROM accounts WHERE id = $1
  -> 200 {"id","name","rate_limit_per_second","burst"}       (404 not_found if the row is gone)
```

## Today: `POST /v1/messages`

```
auth hook -> account id
validator compiler      snake_case -> camelCase, except the keys of metadata and push content.data;
                        strict per-channel schema (discriminated by channel) -> or 422 + pointers
handler                 Idempotency-Key header missing -> 400 idempotency_key_missing
submitMessage           parseIdempotencyKey (1..255, else 422), Message.create (domain rules, else 422),
                        messageFingerprint -- all before the transaction
  BEGIN ISOLATION LEVEL READ COMMITTED                  (PostgresSubmissionUnitOfWork, one pool client)
    pg_try_advisory_xact_lock(hashtextextended(length(account) || ':' || account || key, 0))
      false                    -> ROLLBACK; 409 idempotency_key_in_flight + Retry-After: 1
    SELECT ... FROM idempotency_keys WHERE account_id, key
      found, same fingerprint  -> COMMIT; replay the stored status, headers (Location) and body
      found, other fingerprint -> ROLLBACK; 422 idempotency_key_reused
    SELECT EXISTS (opt_outs)   -> opted out: message.reject(now, 'opted_out'), no outbox row
                                  otherwise: message.enqueue(now)
    INSERT INTO messages; INSERT INTO message_events (accepted, then queued or rejected)
    INSERT INTO outbox (partition_key = account, available_at = scheduled_at ?? now)   only when queued
    respond(message)           the HTTP layer serializes the 201 body (snake_case) and Location
    INSERT INTO idempotency_keys (fingerprint, status, headers, body)
  COMMIT
  -> 201, the prepared body sent as is (no serializer), Location: /v1/messages/{id}
```

## Today: `POST /v1/message-batches`

```
auth hook -> account id
validator compiler      {messages: 1..1000 items}, each a strict per-channel schema plus an optional
                        idempotency_key -> or 422 + pointers (no item or 1001 items: /messages)
handler                 Idempotency-Key header missing -> 400 idempotency_key_missing
submitBatch             parseIdempotencyKey(batch key), requireBatchSize; per item: parseIdempotencyKey
                        and Message.create -> a message, or an invalid result with its field;
                        batchFingerprint over the items as sent -- all before the transaction
  BEGIN ISOLATION LEVEL READ COMMITTED                  (the same unit of work as a single message)
    SELECT bool_and(pg_try_advisory_xact_lock(...)) FROM unnest(namespaces, keys)
                               the batch key (seed 1) and every item key (seed 0, as a single message)
      false                    -> ROLLBACK; 409 idempotency_key_in_flight + Retry-After: 1
    SELECT ... FROM idempotency_keys WHERE (namespace, key) IN (unnest(...))
      batch key found, same fingerprint  -> COMMIT; replay the stored batch response
      batch key found, other fingerprint -> ROLLBACK; 422 idempotency_key_reused
    item by item, in order: a known item key with the same message -> replayed (its message id);
                            with another message -> invalid idempotency_key_reused; otherwise new
    SELECT DISTINCT channel, recipient FROM opt_outs JOIN unnest(...)   -> reject or enqueue each
    INSERT INTO messages SELECT FROM unnest(...)            (batch_id = the batch)  one statement
    INSERT INTO message_events SELECT FROM unnest(...)                              one statement
    INSERT INTO outbox SELECT FROM unnest(...)              queued messages only    one statement
    INSERT INTO message_batches (counts, results)                                   one statement
    INSERT INTO idempotency_keys SELECT FROM unnest(...)    each new item's key with the response
                                                            a single submission would get, and
                                                            the batch key with the batch response
  COMMIT
  -> 201, the prepared body, Location: /v1/message-batches/{id}; never 207
```

## Today: `GET /v1/messages/{id}`

```
auth hook -> account id -> getMessage(messages, account, id)
  SELECT the message WHERE id AND account_id, with its events as json_agg ORDER BY seq
  -> 200 with a weak ETag (304 to a matching If-None-Match); 404 not_found for another account's id
```

## Today: `GET /v1/messages/{id}/events`

```
auth hook -> account id
validator compiler      limit (1..100, 50) and cursor (base64url ["seq", n]) -> or 422 + pointers
listMessageEvents(messages, account, id, { after: seq, limit + 1 })
  SELECT e.* FROM messages m LEFT JOIN LATERAL (events WHERE seq > after ORDER BY seq LIMIT n) e
   WHERE m.id AND m.account_id         no row -> 404 not_found; one row of NULLs -> an empty page
  -> 200 {data, next_cursor} (+ Link while more follow), weak ETag, 304 to a matching If-None-Match
```

## Today: `GET /v1/messages`

```
auth hook -> account id
validator compiler      status, channel, batch_id, created_from / created_to (ISO, with offset;
                        created_from >= created_to -> 422 /created_to), limit, cursor ([created_at, id])
listMessages(messages, { account, filters, before: cursor, limit + 1 })
  SELECT ... FROM messages WHERE account_id AND each filter given AND (created_at, id) < cursor
   ORDER BY created_at DESC, id DESC LIMIT n      (the index (account_id, created_at DESC, id DESC))
  -> 200 {data (no events), next_cursor} (+ Link while more follow), weak ETag, 304
```

## Today: `GET /health/ready`

```
probes (database: pingDatabase(pool), redis: pingRedis(redis), handed in by src/api.ts), all at once
  -> pool.query('SELECT 1')    a checkout waits at most 5 s for a connection
  -> redis.ping()              fails within about a second when Redis is down (createRedis)
       all answer              -> 200 {"status":"ok","checks":{"database":"up","redis":"up"}}
       one throws or times out -> error logged; 503 {"status":"unavailable","checks":{"database":"down","redis":"up"}}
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
(umbrella issue #1). The submission half, the rate limits and the backpressure exist (above); the
worker does not yet, so outbox rows accumulate until the drain lands (TD-05 in
[tech-debt.md](tech-debt.md)), and the backpressure refuses submissions once the oldest of them is
older than `MAX_QUEUE_LAG_SECONDS`.

```
POST (submit a message, Idempotency-Key)
  -> API: rate limit, backpressure (503 while the outbox lags), validate, check opt-out
  -> one transaction: claim the idempotency key, INSERT the message, INSERT its outbox record
  -> 201 with the message and its Location
worker (any number of replicas)
  -> claim due outbox records under a lease (UPDATE ... FROM (SELECT ... FOR UPDATE SKIP LOCKED)),
     each with a fresh claim token; a crashed worker's records come back when the lease ends
  -> pick a provider whose circuit breaker is closed; call it
       success          -> message sent, status webhook queued
       transient error  -> retry later with backoff; repeated failures open the breaker -> failover
       permanent error  -> message failed, status webhook queued
  -> ack (delete the record), retry_later (due again at a time, one more attempt) or release
     (due again at once), each fenced by the claim token: a verdict after a lost lease changes nothing
  -> on shutdown: claim nothing more, wait for the handlers until a deadline, release the rest
  -> deliver status webhooks, signed, with their own retries
```

PostgreSQL carries both the state and the queue ([ADR 0002](adr/0002-transactional-outbox-in-postgresql.md));
the providers are simulated adapters behind one port ([ADR 0003](adr/0003-simulated-providers.md)).
Delivery is at least once, so processing a record must be idempotent
([ADR 0007](adr/0007-at-least-once-delivery-with-idempotent-processing.md)). The claiming half exists
as `PostgresMessageQueue` (architecture.md, "Outbox claims"), not yet wired into the worker.

## External integrations

None today. PostgreSQL is the only dependency; the providers will be in-process simulations.
