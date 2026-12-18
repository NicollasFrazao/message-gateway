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
  -> body parser               application/json or application/merge-patch+json -> 415
                               otherwise; bad JSON -> 400 (a type the route does not list:
                               415 in its own preValidation, after the app's)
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
                        strict per-channel schema (discriminated by channel); webhook_ids 1..10,
                        distinct -> or 422 + pointers
handler                 Idempotency-Key header missing -> 400 idempotency_key_missing
submitMessage           parseIdempotencyKey (1..255, else 422), Message.create (domain rules, else 422;
                        expires_at not after scheduled_at ?? now -> 422 validation_failed at /expires_at),
                        messageFingerprint (expires_at only when set) -- all before the transaction
  only with webhook_ids: SELECT ... FROM webhooks WHERE account_id AND deleted_at IS NULL (one read,
                        outside the transaction); an id not among the enabled ones
                        -> 422 unknown_webhook at /webhook_ids/<i>, before the key is looked up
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
    webhook fan-out            the deliveries of accepted and queued/rejected (see "From a status
                               change to the delivery rows")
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
                        and Message.create -> a message, or an invalid result with its field
                        (expires_at not after the due time: validation_failed at /messages/<n>/expires_at);
                        batchFingerprint over the items as sent -- all before the transaction
  only when a valid item names webhook_ids: one SELECT ... FROM webhooks of the account, outside the
                        transaction; an item naming an id that is not an enabled webhook
                        -> invalid unknown_webhook at /messages/<n>/webhook_ids/<i>, its key not taken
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
    webhook fan-out of every new message's events: one read, one INSERT       two statements at most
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

## Today: `POST /v1/providers/{provider}/callbacks`

```
public route: no auth hook, no IP or account limit, no backpressure
JSON parser             keeps the raw body per request (WeakMap) -> or 400 malformed_request
preValidation (route)   verifyProviderCallback: unknown provider -> 404 not_found
                        no secret, bad X-Callback-Timestamp (outside the tolerance, either way)
                        or X-Callback-Signature != sha256=HMAC(secret, "<ts>.<raw body>") -> 401 invalid_signature
validator compiler      {provider_message_id, status: delivered|failed, reason?} -> or 422 + pointers
receiveProviderCallback -> DeliveryUnitOfWork.run:
  SELECT ... FROM messages WHERE last_provider AND provider_message_id
   ORDER BY created_at DESC LIMIT 1 FOR UPDATE        (messages_provider_message, every month)
  sent -> markDelivered | fail(reason ?? provider_reported_failure); UPDATE + one message_events row
          + the webhook fan-out of that event
  anything else, or no row -> nothing
  -> 204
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

## Today: the worker drains the outbox

```
src/worker.ts -> PostgresMessageQueue.consume(deliverMessages, WORKER_MAX_IN_FLIGHT,
                 signal, WORKER_SHUTDOWN_DEADLINE_MS)
claim   UPDATE outbox SET locked_until = now + 60 s, claim_token = new uuid
          FROM (SELECT due rows, lease absent or over, ORDER BY available_at FOR UPDATE SKIP LOCKED)
          up to the free slots: the claimed batch, handed to the handler in one call
deliverMessages(batch)              three phases for the whole batch (ADR 0015)
  transaction 1   BEGIN READ COMMITTED                 (PostgresDeliveryUnitOfWork, one pool client)
    SELECT ... FROM messages WHERE (id, created_at) IN (unnest(keys))
      ORDER BY id, created_at FOR UPDATE -> Message.restore      (locked in key order: no deadlock)
    for each delivery, in the batch's order:
      no row                     -> ack
      sent, delivered, failed,
      rejected                   -> ack, no provider call                     (a redelivery)
      queued, deadline passed    -> fail(expired); ack
                                    deadline = the earlier of expires_at and
                                    MESSAGE_TTL_SECONDS after scheduled_at ?? created_at
      queued                     -> BreakerStore.read(route plan)       (Redis MGET, once per channel
                                    and batch; none when down)
                                    nextProvider(route plan, last provider, breakers)
                                    every breaker open -> retry_later at the earliest cooldown
                                    end, no attempt counted
                                    Bulkheads.tryAcquire(provider)   (PROVIDER_<NAME>_CONCURRENCY)
                                    no slot -> nothing changed; release at now + 200 ms,
                                    no attempt counted, no failover
                                    startAttempt -> sending, attempts + 1, last_provider
      sending                    -> Bulkheads.tryAcquire(last provider); no slot -> as above
                                    the same attempt again                (a crash after
                                    transaction 1, or a rate-limited call)
      no route plan, or the breaker store throws -> that delivery alone: logged, retry_later in 5 s
    UPDATE messages FROM unnest(...)             every message that changed, one statement
    INSERT INTO message_events SELECT FROM unnest(...)   their new events, each message's
                                    numbered after its own max(seq), one statement
    webhook fan-out                 the deliveries of those events: one read, one INSERT
    COMMIT
  for every attempt, at once, no transaction open:
    provider.send({ idempotencyKey: messageId:attempt, ... })
    BreakerStore.record(provider, outcome, now)   (Redis Lua script; skipped when down)
                                    failure: transient_error, timeout, send throws
                                    success: accepted, permanent_error; nothing: rate_limited
    slot.release()                  the bulkhead slot, given back on every way out
    send throws, or the provider is not configured -> that delivery alone: logged, retry_later
                                    in 5 s, still sending
  transaction 2   only when a provider answered; BEGIN READ COMMITTED
    SELECT ... WHERE (id, created_at) IN (unnest(attempted keys)) ORDER BY ... FOR UPDATE
    for each answered attempt:
      no longer this attempt     -> ack when done, release when queued  (another worker
                                    took it over after the lease ended; the verdict is fenced anyway)
      rate_limited               -> nothing saved; retry_later at its retryAt, still sending
                                    (or fail(expired) when retryAt is past the deadline)
      decideAfterAttempt(RETRY_* policy, result, attempt, now, deadline)
        accepted                 -> markSent(providerMessageId); ack
        transient_error, timeout -> enqueue(reason = the result's kind);
                                    retry_later at now + full-jitter backoff
        permanent_error          -> fail(permanent_error); ack
        last attempt failed      -> fail(attempts_exhausted); ack
        retry past the deadline  -> fail(expired); ack
    UPDATE messages FROM unnest(...); INSERT INTO message_events SELECT FROM unnest(...)
    webhook fan-out                 the deliveries of the new events: one read, one INSERT
    COMMIT                          before any verdict reaches the queue
  a store failure in either transaction -> the handler throws: every row of the batch retried
verdicts settled for the whole batch, in at most two statements, each fenced by claim_token:
         DELETE FROM outbox USING unnest(keys, tokens) ... RETURNING          the acks
         UPDATE outbox ... FROM unnest(keys, tokens, times, added attempts) ... RETURNING
           retry_later: available_at = at, attempts + 1;
           release: clear the claim, and available_at = at when it has one
         a row not returned -> lost_lease for that row, logged, nothing changed; the rest apply
         the handler throws, or gives the wrong number of verdicts -> every row of the batch
         retried in 5 s, one handler_failed per row
SIGTERM  stop claiming; wait up to WORKER_SHUTDOWN_DEADLINE_MS; release every row of the batches
         still in flight, ignoring their late verdicts;
         wait for a maintenance run in flight; close the pool
```

Where it can fail, and what follows:

| Failure point | What is committed | What happens next |
| --- | --- | --- |
| Crash or error before transaction 1 commits | nothing | the lease ends (or the batch is retried in 5 s) and the messages are `queued` again for the next claim |
| Crash after transaction 1, before or during the calls | `sending`, attempt *n*, for each attempted message | the next claim makes attempt *n* again with the same key; a provider that took it answers its first result without sending again |
| A provider is unreachable (`send` throws) | `sending`, attempt *n* | that row alone is due again in 5 s, and attempt *n* is made again with the same key; the rest of the batch keeps its verdicts |
| Crash after transaction 2, before the settle | the outcomes (`sent`, `queued`, `failed`) | the rows stay leased until the lease ends; the next claim finds `sent` or `failed` and acknowledges without calling a provider or writing an event, or `queued` and starts attempt *n + 1* |
| The verdict arrives after the lease ended | the outcome | the verdict matches no row (`lost_lease`); whichever worker holds the row now decides from the committed status |
| The database is unreachable while claiming or writing a verdict | as above | `store_failed` is logged; the lease ending makes the row due again |
| SIGTERM with deliveries in flight | as above, per batch | after `WORKER_SHUTDOWN_DEADLINE_MS` every row of a batch still running is released, and the next worker resumes them from the committed status |

## Today: from a status change to the delivery rows

Every transaction that records a status event of a message also writes the deliveries it owes its
webhooks, through `writeWebhookDeliveries`, after the messages and their events ([ADR 0017](adr/0017-messages-may-name-their-webhooks-routing-filtered-at-each-event.md)):
`submitMessage`, `submitBatch`, both transactions of `deliverMessages`, and `receiveProviderCallback`.

```
the messages saved in the transaction, each with the events it recorded since it was created or loaded
  none with a new event        -> nothing read, nothing written
  SELECT ... FROM webhooks WHERE account_id = ANY(the messages' accounts) AND deleted_at IS NULL
    ORDER BY id FOR SHARE      one read; the webhooks stay locked against a delete until COMMIT
  for each message, for each new event (type message.<status>):
    webhookReceivers(message, type, live webhooks)
      webhook_ids named        -> those, in order, each subscribed to the type by its events;
                                  a named one not live -> skipped as deleted, disabled -> as disabled
      none named               -> every enabled webhook of the account subscribed to the type
    each skip                  -> Metrics.increment('webhook_skipped'); onWebhookSkipped (debug log)
    receivers                  -> one event id (IdGenerator), the payload
                                  { id: event id, event, created_at: event time,
                                    data: { message: the message as it stands } },
                                  and one row per receiver: pending, 0 attempts, available now
  INSERT INTO webhook_deliveries SELECT FROM unnest(...)   every row of every event, one statement
COMMIT                         the event and its deliveries together, or neither
```

`DELETE /v1/webhooks/{id}` runs, in one transaction, `UPDATE webhooks SET deleted_at` (fenced by
`version`) and, when it matched, `UPDATE webhook_deliveries SET status = 'cancelled', reason =
'webhook_deleted' WHERE webhook_id AND status = 'pending'`. The first waits for any fan-out holding
the webhook `FOR SHARE`, so the cancel sees what that fan-out committed.

## Today: from a delivery row to the receiver

The worker's second loop, `PostgresWebhookDeliveryQueue.consume(dispatchWebhookDeliveries)`, drains
the `pending` deliveries under leases, as the outbox's drain does
([ADR 0019](adr/0019-webhook-delivery-retries-classified-by-response-under-a-24-hour-deadline.md)):

```
claim                          one autocommitted UPDATE ... FROM (SELECT ... FOR UPDATE SKIP LOCKED):
                               due pending rows, a fresh claim token each, at most WEBHOOK_MAX_IN_FLIGHT
dispatchWebhookDeliveries(batch)
  SELECT ... FROM webhooks WHERE id = ANY(the batch's webhook ids)   one read, deleted ones included
  for each delivery, at once:
    webhook deleted (or gone)  -> settle cancelled, reason webhook_deleted, no attempt
    created_at + 24 h passed   -> settle failed, reason expired, no attempt
    webhook disabled           -> release, due in 60 s, no attempt;
                                  Metrics.increment('webhook_delivery_skipped_disabled')
    otherwise                  -> body = JSON of the stored payload
                                  X-Webhook-Signature = sign(webhook.secretsAt(now), body, now)
                                  POST url with Content-Type: application/json, X-Webhook-Id (the event
                                  id), X-Webhook-Event, X-Webhook-Attempt (attempts + 1), the signature
                                  through HttpWebhookSender: the address checked at connect time
      decideAfterWebhookAttempt(result)
        2xx                    -> settle delivered
        408, 429, 5xx, timeout, connection error
                               -> retry_later at Retry-After (seconds or HTTP date) or backoff;
                                  settle failed attempts_exhausted at WEBHOOK_MAX_ATTEMPTS, or
                                  expired when the retry would be due at or after created_at + 24 h
        other status, 3xx too  -> settle failed http_<code>
        blocked address        -> settle failed blocked_address
      each with its attempt: at, status code, reason, duration
    a delivery that throws     -> release, due in 5 s, no attempt; logged at error
settle (one transaction)       UPDATE the settled rows; UPDATE the requeued rows;
                               INSERT INTO webhook_delivery_attempts the attempts of the rows whose
                               claim held; each fenced by its claim token and status = 'pending'
```

A reader that throws fails the whole batch: every row is released after 5 s and no attempt is
recorded. On SIGTERM the loop stops claiming, waits up to `WORKER_SHUTDOWN_DEADLINE_MS` for the
posts in flight, and releases the rows of those that have not finished, alongside the outbox's
drain.

## Today: a status change, end to end to the receiver and back through the API

The whole path of one status event, each step told in full in the section it links to:

```
a status change                POST /v1/messages, a drain's transactions, a provider callback
                               (see "POST /v1/messages", "the worker drains the outbox",
                               "POST /v1/providers/{provider}/callbacks")
  fan-out, same transaction    one webhook_deliveries row per receiving webhook, pending, under one
                               event id (see "from a status change to the delivery rows");
                               a webhook deleted later -> its pending rows cancelled, webhook_deleted
dispatcher                     claims the due rows and posts each one, signed
                               (see "from a delivery row to the receiver")
  receiver                     verifies X-Webhook-Signature with verify of src/webhook-verify.ts
                               and answers: 2xx -> delivered; 408, 429, 5xx -> pending again at the
                               backoff; another status -> failed http_<code>
  attempt rows                 one webhook_delivery_attempts row per post, in the settle's transaction
GET /v1/webhooks/{id}/deliveries[/{delivery_id}]
                               the client lists them, or reads one with its attempt_history
                               (API conventions, "Webhook deliveries")
POST /v1/webhooks/{id}/deliveries/{delivery_id}/attempts
                               a failed one back to pending, due now, for one more post under a new
                               24-hour deadline (ADR 0016); the dispatcher's next claim posts it
```

`test/integration/webhooks-end-to-end.test.ts` runs this path whole: four webhooks on one local
receiver (always 2xx, 503 once, 400, deleted partway), three messages naming all, two or two of them,
the drain, the callbacks and the dispatcher in rounds on one `FakeClock`, then a manual attempt.

## The message path the phases build

The target design, recorded here so each phase fits into it; the details land with the phases
(umbrella issue #1). The submission half, the rate limits, the backpressure and the drain with its
retries and expiry, the circuit breakers with the failover they drive, and the bulkheads per
provider, exist (above); webhooks can be registered at `/v1/webhooks`
([ADR 0016](adr/0016-webhooks-as-a-resource-per-message-routing-and-signatures-shared-with-the-dispatcher.md)),
each status event writes the deliveries it owes them, and the worker posts them, signed, with
their own retries (above).

```
POST (submit a message, Idempotency-Key)
  -> API: rate limit, backpressure (503 while the outbox lags), validate, check opt-out
  -> one transaction: claim the idempotency key, INSERT the message, INSERT its outbox record
  -> 201 with the message and its Location
worker (any number of replicas)
  -> claim due outbox records under a lease (UPDATE ... FROM (SELECT ... FOR UPDATE SKIP LOCKED)),
     each with a fresh claim token, handed to the handler as one claimed batch; a crashed worker's
     records come back when the lease ends
  -> pick a provider whose circuit breaker is closed; take a slot of its bulkhead, or release the
     record to wait in the queue when the provider is at its limit; call it
       success          -> message sent, status webhook queued
       transient error  -> retry later with backoff; repeated failures open the breaker -> failover
       permanent error  -> message failed, status webhook queued
  -> ack (delete the record), retry_later (due again at a time, one more attempt) or release
     (due again at once, or at a time, no attempt counted), settled for the whole batch at once, each
     fenced by the claim token: a verdict after a lost lease changes nothing
  -> on shutdown: claim nothing more, wait for the claimed batches until a deadline, release the rest
  -> deliver status webhooks, signed, with their own retries
```

PostgreSQL carries both the state and the queue ([ADR 0002](adr/0002-transactional-outbox-in-postgresql.md));
the providers are simulated adapters behind one port ([ADR 0003](adr/0003-simulated-providers.md)).
Delivery is at least once, so processing a record must be idempotent
([ADR 0007](adr/0007-at-least-once-delivery-with-idempotent-processing.md)), which `deliverMessages`
is: see "Today: the worker drains the outbox". A claimed batch writes a constant number of statements
per table whatever its size ([ADR 0015](adr/0015-claimed-batches-with-grouped-delivery-writes.md)).

## External integrations

None today. PostgreSQL is the only dependency; the providers are in-process simulations
([ADR 0003](adr/0003-simulated-providers.md)).
