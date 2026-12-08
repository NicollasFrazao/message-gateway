# 0005. Idempotency stored with the response, in the submission transaction

- Status: accepted
- Date: 2026-12-07

## Context

A client that submits a message and loses the response (a timeout, a dropped connection, a crashed
load balancer) cannot know whether the message was accepted. It retries. Without help, every retry
is a second message, and a second SMS is a real cost and a real annoyance to the recipient. The API
takes an `Idempotency-Key` header on `POST /v1/messages` so a retry is safe, which raises three
questions: what a retry gets back, how two requests with the same key that arrive together are kept
from both creating a message, and how the key stays in agreement with the message it stands for.

## Options

1. **Store the response with the key, in the submission's transaction, behind an advisory lock.**
   One transaction takes a non-blocking advisory lock on (account, key), looks the key up, and either
   replays the stored response or writes the message, its events, its outbox row and the key with the
   serialized response.
2. **Store only the message id with the key, and rebuild the response on a retry** from the message
   as it is now.
3. **A unique constraint alone**: insert the key first and let the second request fail on the
   conflict, then read what the first one wrote.
4. **A key store outside PostgreSQL** (Redis) with a TTL.

## Decision

Option 1.

```
before the transaction   parse the key (1 to 255 characters), Message.create, messageFingerprint
BEGIN (READ COMMITTED)
  pg_try_advisory_xact_lock(hashtextextended(length(account) || ':' || account || key, 0))
     refused            -> 409 idempotency_key_in_flight, Retry-After: 1
  SELECT the key
     same fingerprint   -> replay the stored status, headers and body
     other fingerprint  -> 422 idempotency_key_reused
  opted out?            -> reject(now, 'opted_out'), no outbox row
     otherwise          -> enqueue(now), outbox row available at scheduled_at ?? now
  INSERT message, events, outbox row, then the key with the response the HTTP layer serialized
COMMIT
```

- **The response, not the id.** A retry must get what the first request would have got, byte for
  byte, including the `Location`. Rebuilding it (option 2) answers with the message as it is now: a
  retry an hour later would show `delivered` where the first answer said `queued`, and any change to
  the representation would change old replays.
- **The HTTP layer serializes the response inside the transaction**, through a `respond` callback the
  use case calls once the message is decided. The application stays free of HTTP and JSON; the bytes
  stored are the bytes sent.
- **The body is `text`, not `jsonb`.** `idempotency_keys.response_body` is a `text` column because
  `jsonb` normalises the JSON on write: it reorders keys, drops whitespace and duplicate keys, and
  rewrites numbers. A replay read back from `jsonb` would be equivalent JSON, but not byte-identical
  to the first response. `text` keeps the bytes exactly as the HTTP layer serialized them.
- **A non-blocking lock, not a waiting one or a constraint.** A second request while the first is
  open gets 409 with `Retry-After: 1` at once, instead of holding a connection while it waits. A
  unique constraint alone (option 3) lets both requests do the work before one fails on commit, and
  the loser would have to answer from a row its own snapshot cannot see.
- **READ COMMITTED.** Each statement sees what committed before it started, so a request that takes
  the lock after another request released it (by committing) sees that request's key. A snapshot
  taken earlier, as REPEATABLE READ takes it, could miss it.
- **The fingerprint** (`messageFingerprint`, from the validated message) tells a retry from a new
  request reusing the key: the same normalised recipient written another way is the same request.
- **The lock id** prefixes the account with its length, so no two (account, key) pairs hash the same
  text. A 64-bit collision only makes one key wait for another's retry, never mixes their records.
- **PostgreSQL, not Redis** (option 4): the key, the message and the outbox row commit together or
  not at all ([ADR 0002](0002-transactional-outbox-in-postgresql.md)); a store outside the
  transaction could remember a key whose message rolled back, or forget one whose message committed.

## Consequences

- `SubmissionUnitOfWork` is the first transaction port: `run(work)` hands the work repositories bound
  to one transaction. The pattern is in [architecture.md](../architecture.md), "Transactions".
- Every row of `idempotency_keys` holds a whole response body; keys need an expiry before volume
  matters (indexed by `created_at` for it).
- A request that arrives while another with its key is open is refused, not queued; clients must
  honour `Retry-After`.
- A refused message (an opted-out recipient) is still a 201 with `status: "rejected"`: the request
  succeeded in recording the message, and the replay of it is the same 201.
