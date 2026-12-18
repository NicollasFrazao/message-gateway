# 0007. At-least-once delivery with idempotent processing

- Status: accepted
- Date: 2026-12-09

## Context

Every queued submission leaves a row in `outbox` ([ADR 0002](0002-transactional-outbox-in-postgresql.md)),
and the worker must drain it (#5). The worker runs as several replicas, each handling many rows at
once, and any of them can die mid-delivery: a deploy, an out-of-memory kill, a lost network. Rows
must be shared out so two workers do not deliver the same message at the same moment, and a row a
dead worker held must come back without an operator. The API and the worker reach PostgreSQL through
PgBouncer in transaction mode (architecture.md, "Connection budget and PgBouncer"), so nothing may
hold a lock or a session across statements.

No design delivers exactly once across a provider call: a worker can die after the provider accepted
a message and before it recorded so. The choice is between losing that message (at most once) and
sending it again (at least once).

## Options

1. **Leases in the row**: a claim sets `locked_until` and a fresh `claim_token` in one
   `UPDATE ... FROM (SELECT ... FOR UPDATE SKIP LOCKED)`; every later write names the token.
2. **A transaction held open for the delivery**: `SELECT ... FOR UPDATE SKIP LOCKED`, call the
   provider, delete the row, commit.
3. **Session advisory locks** per row.
4. **Delete on claim** (at most once).

## Decision

Option 1: **at least once, with idempotent processing**, behind a `MessageQueue` port.

```
MessageQueue.consume(handler, { concurrency, signal, shutdownDeadlineMs, onIncident? }) -> ConsumeSummary
  claim:   UPDATE outbox SET locked_until = now + lease, claim_token = gen_random_uuid()
           FROM (SELECT ... WHERE available_at <= now AND (locked_until IS NULL OR locked_until <= now)
                 ORDER BY available_at LIMIT free FOR UPDATE SKIP LOCKED)
  handler(delivery) -> ack | retry_later(at) | release
  ack:     DELETE ... WHERE key AND claim_token = $token
  retry:   UPDATE ... SET available_at = at, attempts + 1, claim cleared WHERE key AND claim_token = $token
  release: UPDATE ... SET claim cleared WHERE key AND claim_token = $token
MessageQueue.stats() -> QueueSnapshot
```

- **The lease, not a lock, holds the row.** The claim is one autocommitted statement: `SKIP LOCKED`
  keeps concurrent claims from waiting on or taking each other's rows while it runs, and once it
  commits, `locked_until` keeps them off the row. Nothing spans two statements, so PgBouncer may move
  the consumer to another server connection between any two of them (option 2 holds a connection,
  and a transaction, for the whole provider call; option 3 needs a session PgBouncer does not keep).
- **A crashed consumer's rows come back by themselves**, once their lease passes. Nothing has to
  notice the crash.
- **Every verdict is fenced by the claim token.** A consumer that stalls past its lease (a long GC
  pause, a partition) may find its row claimed again by another; its late `ack`, `retry_later` or
  `release` then matches no row and changes nothing. It is reported as a `lost_lease` incident and
  counted in the summary. Fencing by token rather than by `locked_until > now` lets a late verdict
  through when nobody claimed the row in between, which is safe, and refuses it whenever someone did.
- **The lease is measured on the injected `Clock`**, as is the due time, so the tests move a fake
  clock instead of sleeping. The workers' clocks must agree to well within the lease; the queue
  stats measure age on the database's `now()`, as they did before.
- **`retry_later` counts a delivery, `release` does not.** `attempts` is the deliveries tried;
  `release` is for work the handler did not start (shutdown, a breaker that is open), so it leaves
  the row due at once, in its place.
- **A handler that throws** has its row retried after `failureRetryDelayMs`, counted like
  `retry_later`, and is reported as `handler_failed`; the loop keeps running. A claim or a verdict the
  store fails to write is reported as `store_failed`; the lease expiring makes the row due again.
- **Graceful stop.** When the signal aborts, the loop claims nothing more, waits for the handlers
  still running until `shutdownDeadlineMs`, then releases the rows of those that have not returned;
  their late verdicts are ignored. A deploy therefore hands its unfinished work back at once instead
  of waiting out the lease.
- **Waits go through a `Timer` port** (`wait(ms, signal)`): the idle poll and the shutdown deadline.
  The tests drive a manual timer, so none of them sleeps.
- **No new index.** The claim walks `outbox_available_at`, earliest first, and filters out the leased
  rows, which are at most the consumers' total concurrency (`hot-query-plans.test.ts`).

## Consequences

- **A message can be delivered twice**: when a consumer dies, or stalls past its lease, after the
  provider accepted the message and before the `ack`. Processing must be idempotent: the delivery
  handler (a later sub-issue of #5) must record each attempt so a repeated delivery is recognised, and
  pass the message id to the provider as its idempotency key where the provider has one. Status
  webhooks inherit the same guarantee, and say so to their receivers.
- **The lease bounds a delivery.** A handler that takes longer than the lease loses its row to
  another consumer; handlers must time their provider calls out well within it. There is no lease
  renewal yet.
- **A crash delays a row by up to the lease.** A short lease redelivers sooner and risks more
  duplicates; a long one delays recovery.
- A consumer polls when it finds nothing due; the interval trades latency for idle queries. `LISTEN`
  is not available through PgBouncer in transaction mode.
- `QueueStats` now counts only the due rows no consumer holds, so the backpressure measures the work
  waiting, not the work in progress.
- Both adapters share the loop (`src/infrastructure/lease-consumer.ts`), and one contract suite runs
  on the PostgreSQL adapter, on the in-memory one in `test/support/`, and through PgBouncer.
- The queue is not wired into `src/worker.ts` yet; the delivery sub-issue of #5 does that.
- The lease loop now serves two queues: since #126 it is generic over the claimed row and the
  verdict, and `PostgresWebhookDeliveryQueue` drains `webhook_deliveries` with it under the same
  leases and fencing tokens, its verdicts fenced as well by the row still being `pending`.

> Noted 2026-12-18, [ADR 0020](0020-real-providers-on-aws.md): a real provider with no idempotency
> token of its own (Amazon SES) is made idempotent by the provider idempotency store
> (`provider_idempotency_keys`): each send claims its `messageId:attempt` key, and a key SES answered
> for good is never sent again, by any worker. The window this record accepts is narrowed, not
> closed: a call that times out is released and retried, and SES may already have sent it, so the
> recipient may get the message twice.
