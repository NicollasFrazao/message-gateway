# 0019. Webhook delivery retries, classified by response, under a 24-hour deadline

- Status: accepted
- Date: 2026-12-16

## Context

Every status event writes the deliveries it owes its webhooks in `webhook_deliveries` (ADR 0016),
and the worker drains them under leases, as it drains the outbox (ADR 0007). The receivers are the
clients' own servers. They go down, deploy, rate-limit and answer errors that will never succeed.
The dispatcher must tell these apart. It must bound how long it keeps trying, respect a receiver
that asks it to slow down, keep a record an operator can read, and treat a disabled webhook as a
pause rather than a failure.

## Options

1. **Retry everything that is not a 2xx, up to a count.** Simple, but a 400 or a 404, which will
   never succeed, is posted again ten times, and a redirect sends the body somewhere the client did
   not register.
2. **Classify each result, retry only what may succeed, with backoff, under a count and a deadline.**
   This is what the outbox's drain does for providers (ADR 0004), applied to HTTP.
3. **Hand the deliveries to a hosted dispatcher.** This is out of scope: the gateway runs its own,
   in the format of sqs-webhook-dispatcher (ADR 0016).

## Decision

Option 2. The rule is `decideAfterWebhookAttempt` in `src/domain/webhook-delivery.ts`, a pure
function of the policy, the result, the attempt number, the time and the deadline.

- **Classification.**
  - A 2xx is `delivered`.
  - A 408, a 429, a 5xx, a timeout and a connection error are retried.
  - Any other status, a 3xx included, is `failed` at once with the reason `http_<code>`. Redirects are
    never followed (ADR 0016), so a 3xx cannot succeed later.
  - A blocked address (the host resolved inside the network when the sender connected) is `failed`
    at once with the reason `blocked_address`.
- **Backoff.** Exponential with full jitter, `backoffDelayMs` of `retry-policy.ts`, under
  `WEBHOOK_RETRY_BASE_DELAY_MS` (1 s) and `WEBHOOK_RETRY_MAX_DELAY_MS` (one hour).
- **`Retry-After` is honoured** on a retried response, in delta seconds or as an IMF-fixdate HTTP
  date taken relative to when the response arrived. It is parsed in the domain. A value that does
  not parse, the obsolete date forms included, falls back to backoff. It is not capped by
  `WEBHOOK_RETRY_MAX_DELAY_MS`: the receiver knows when it will be back.
- **Limits.** Retries stop at `WEBHOOK_MAX_ATTEMPTS` (10) with the reason `attempts_exhausted`. They
  also stop when the next attempt would be due at or after **`created_at` plus 24 hours**, with the
  reason `expired`. A `Retry-After` past the deadline is treated the same way. The deadline is counted
  from when the delivery was written, not from the first attempt, so a backlog does not stretch it. A
  delivery claimed already past it fails as `expired` without being posted.
  *Amended by #91:* a manual attempt renews both for its delivery. It stores an attempt limit of the
  attempts made plus one and a deadline 24 hours after the request (`attempt_limit` and `deadline_at`
  on `webhook_deliveries`, since migration 018), which the dispatcher uses in place of
  `WEBHOOK_MAX_ATTEMPTS` and `created_at` plus 24 hours; a delivery without them behaves as above.
  The rule itself lands in ADR 0016 with #140.
- **The final status keeps the last status code** (`null` when none arrived) and its reason.
- **One `webhook_delivery_attempts` row per post**, in the transaction that settles or requeues the
  delivery, fenced by its claim (ADR 0007). It holds the time, the status, the reason of that attempt
  (`http_503`, `timeout`, `null` for a 2xx) and the duration. A delivery that failed after ten 503s
  stores `attempts_exhausted`, and its last attempt row says `http_503`.
- **A deleted webhook's delivery is `cancelled`** with the reason `webhook_deleted` and no attempt.
  This covers the delete that lands after the claim, which the delete's own cancel cannot reach.
- **A disabled webhook's delivery is skipped, not failed.** It is released, due again a minute later,
  with no attempt recorded, and counted as `webhook_delivery_skipped_disabled`. Disabling a webhook
  is a pause: enabling it again before the deadline delivers what it was owed. After the deadline
  the delivery fails as `expired`.
- **A delivery that throws on its own**, such as a webhook with no secret to sign with, is released
  after the failure delay with no attempt, since no post is known to have been made.

## Consequences

- A receiver that is down for an hour gets its events once it is back, and one that answers 400 is
  told once.
- With the defaults, the nine waits between ten attempts are capped at 1 s to 256 s, at most about
  8.5 minutes in all, so `attempts_exhausted` usually comes well before `expired`. The deadline binds when `Retry-After`
  or a raised `WEBHOOK_MAX_ATTEMPTS` asks for long waits.
- A disabled webhook costs one claim a minute per pending delivery until it is enabled, deleted, or
  the deliveries expire.
- Delivery is at least once: a receiver may get an event twice and deduplicates on `X-Webhook-Id`,
  the event id, which is the same across attempts and webhooks.
- `webhook_delivery_attempts` grows with every post. Since #58, maintenance deletes a delivered delivery's attempts with it, 30 days after it was delivered; those of pending, failed and cancelled deliveries are kept ([ADR 0011](0011-monthly-partitions-and-retention-by-dropping-partitions.md)).
