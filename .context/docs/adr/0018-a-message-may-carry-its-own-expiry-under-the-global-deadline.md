# 0018. A message may carry its own expiry, under the global deadline

- Status: accepted
- Date: 2026-12-16

## Context

Every message has a deadline: `MESSAGE_TTL_SECONDS` (a day by default) after it is due, its
`scheduled_at` or, without one, its acceptance. Past it, delivery fails the message as `expired`
rather than send it late (ADR 0004). One deadline for every message suits none of them well. A
one-time code is worthless after five minutes, and a reminder for a 3 pm appointment is worse than
nothing at 4 pm. With only the global deadline, the gateway keeps retrying and failing over such
messages long after the client would rather they were dropped.

The question is how a client sets a deadline for one message without losing the bound the global one
gives the operator.

## Options

1. **Keep the global deadline only.** The client cannot say when a message stops being worth sending.
2. **A relative TTL per message** (`ttl_seconds`), counted from the due time. A client that knows
   the absolute time something stops mattering, an appointment or a sale that ends, has to compute
   the difference, and a retry sent later with the same body asks for a different instant.
3. **An absolute `expires_at` per message, bounded by the global deadline.** The effective deadline
   is whichever comes first.

## Decision

Option 3.

- A submission, single or batch item, may carry `expires_at`, in RFC 3339 with an offset (`Z` or
  `±hh:mm`). It must be **after the time the message is due**: its `scheduled_at`, or now without
  one. A value that is not is refused with 422 `validation_failed` at `/expires_at` for a single
  message, and makes a batch item `invalid` with the same code at `/messages/<n>/expires_at`, as any
  invalid item is (the rest of the batch goes on).
- It is stored as given, in `messages.expires_at timestamptz NULL` (migration 016); a message
  submitted without it stores `NULL`.
- **The effective deadline is the earlier of the two**: the message's `expires_at` and
  `MESSAGE_TTL_SECONDS` after it is due. The global deadline stays an upper bound an operator
  controls: a client cannot keep a message in the outbox for longer than the gateway allows.
- Delivery holds the message to the effective deadline wherever it held it to the global one: before
  the first attempt, on every retry decision, on every failover, and when a rate-limited provider
  asks to be called again later.
- **Every message route answers `expires_at` as the effective deadline**, never null: the earlier of
  the two, counted with the API's `MESSAGE_TTL_SECONDS`. The client reads the instant past which the
  message will not be sent, whatever set it. The API and the worker read the same variable.
- The idempotency fingerprint of a message includes `expires_at` only when the message names one,
  as `webhook_ids` (ADR 0017), so the fingerprints stored before this change keep matching. The same
  key with another `expires_at`, or with none after one, is `idempotency_key_reused`. Two writings
  of the same instant (`…T12:00:00Z` and `…T09:00:00-03:00`) are the same request.

## Consequences

- A client can drop a message that has stopped mattering without cancelling it, and the operator
  still bounds how long any message may wait.
- The representation does not show what the client sent when the global deadline comes first; it
  shows what will happen. A client that wants its own value back keeps it, as it keeps the body it
  sent.
- `expires_at` in a stored response is counted with the TTL in force at submission: a replay answers
  those bytes (ADR 0005), and a `GET` after the TTL was changed answers the new deadline. A change of
  `MESSAGE_TTL_SECONDS` takes effect on the worker and the API together, at their restarts.
- The webhook payload carries the message without `expires_at`, so building it needs no TTL; it is
  the only field the payload and `GET /v1/messages/{id}` do not share.
- The simulated providers take no TTL. A real provider that does (an SMS validity period, an APNs
  expiration) should be given the time left before the effective deadline at each attempt; that is
  for the provider integrations (#119, #120).
- The storage, the domain and delivery landed first (#122), with submissions writing `NULL`; the API
  field, the fingerprint and the representation came next (#123).
