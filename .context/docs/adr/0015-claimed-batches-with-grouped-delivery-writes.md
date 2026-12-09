# 0015. Claimed batches with grouped delivery writes

- Status: accepted
- Date: 2026-12-09

## Context

The drain claims due outbox rows under leases ([ADR 0007](0007-at-least-once-delivery-with-idempotent-processing.md)),
up to as many as the worker has free slots (`WORKER_MAX_IN_FLIGHT`). Until #57, every claimed row
was then delivered on its own: two transactions per message, each with its own `SELECT ... FOR
UPDATE`, `UPDATE messages` and `INSERT INTO message_events`, and one outbox statement per verdict.
A claim of N rows cost about 6N statements and 4N `BEGIN`/`COMMIT` round trips, each through
PgBouncer in transaction mode, where every transaction also takes and gives back a server
connection. The work grows with the drain's throughput, not with what the database has to do: the
statements of one claim touch the same tables, in the same shape, one row at a time.

#57.1 handed each claim to the handler as one **claimed batch** and settled its verdicts with at most
two outbox statements. This record covers the second half: the delivery writes of a batch.

## Options

1. **One delivery per message**, as before: simple, and a slow provider delays only its own message,
   but N times the statements and the round trips.
2. **One pair of transactions per batch**: the first loads, prepares and saves every message of the
   batch, the provider calls run at once with no transaction open, and the second applies every
   answer and saves them; each transaction writes each table with one statement over `unnest(...)`
   arrays.
3. **One transaction around the whole batch, calls included**: the fewest round trips, but a
   transaction, its row locks and a server connection held for as long as the slowest provider call,
   which ADR 0002 and the connection budget rule out.

## Decision

Option 2: `deliverMessages(dependencies, deliveries)` is the drain's batch handler.

```
phase 1  BEGIN
         SELECT ... FROM messages WHERE (id, created_at) IN (SELECT * FROM unnest($ids, $created))
           ORDER BY id, created_at FOR UPDATE
         prepare each delivery, in the batch's order (expiry, breakers, route, bulkhead slot, attempt)
         UPDATE messages ... FROM unnest(...)                       -- the messages that changed
         INSERT INTO message_events ... SELECT FROM unnest(...)     -- numbered after each max(seq)
         COMMIT
phase 2  every provider call at once, no transaction open; each slot held until its breaker outcome
phase 3  BEGIN                                                     -- only when a provider answered
         SELECT ... the attempted messages ... ORDER BY id, created_at FOR UPDATE
         apply each answer (sent, retry, give-up; a message taken over is left alone)
         UPDATE messages ... FROM unnest(...); INSERT INTO message_events ... SELECT FROM unnest(...)
         COMMIT
then     the queue settles the verdicts: DELETE ... USING unnest(...); UPDATE outbox ... FROM unnest(...)
```

- **A constant statement count.** Whatever N is, a batch writes at most two `UPDATE messages`, two
  `INSERT INTO message_events` (one of each per transaction) and the two outbox statements of the
  settle, and opens two transactions. Through PgBouncer that is two server-connection checkouts per
  batch instead of 2N, and a batch of 50 sends as many statements as a batch of one.
  A statement is skipped when it has nothing to write.
- **Events numbered per message in one statement.** The `INSERT` joins the new events, each with its
  position among its message's new ones, to the stored `max(seq)` of each message of the batch, so
  every message's events continue its own sequence. The row locks of the load keep two deliveries of
  one message from numbering at once.
- **Lock ordering rules out deadlocks.** The load locks the batch's rows in `ORDER BY id,
  created_at`, whatever order the batch came in. Two workers that hold overlapping batches, as when
  one took over rows whose lease ended, lock their common rows in the same order, so one waits for
  the other instead of each holding a row the other needs. The `ORDER BY` makes that a property of
  the statement, not of the plan the planner happens to choose.
- **Status before ack.** Both transactions commit before the verdicts reach the queue. A crash
  between the commit and the settle leaves the rows leased; once the lease ends they are claimed
  again, and the delivery finds each message as committed: a `sent` or final one is acknowledged with
  no provider call and no event written.
- **Failures stay per delivery where they can.** Preparing a delivery and applying an answer read no
  store but the breakers, so a delivery whose provider throws or is not configured, whose channel has
  no route plan, or whose answer does not apply gets its own `retry_later` and is reported, and the
  transaction goes on for the others. A failure of the store itself fails the transaction, and the
  queue retries the whole batch, as it did for one message.
- The per-message rules do not change: the idempotency key `messageId:attempt`, the bulkhead slot
  taken before an attempt starts (in the batch's order), the breaker outcome of each call, the
  fencing of a message another consumer took over, and the redelivery of a `sending` message with the
  same key. The breakers of a channel are read once per batch.

## Consequences

- **A batch waits for its slowest call.** The verdicts of a batch, and its second transaction, come
  once every call of the batch has answered, so a slow provider delays the acks of the fast messages
  claimed with it, and the batch keeps its slots meanwhile (#57.1). New batches still use the free
  slots. The wait is bounded by how long a provider takes to answer, its own timeout for a real
  adapter, a `timeout` answer included, and in the end by the lease: a batch still waiting when its
  lease ends is claimed again by another worker, whose delivery is fenced like any other.
- Bulkheads keep a slow provider from holding more than its limit of a batch's calls; the rest of
  its messages in the batch are released at once, in phase 1, and wait in the queue.
- A message that no longer parses (`Message.restore` throws) fails the load of its whole batch, and
  the batch is retried; with one delivery per message only that message was. Such a row is a bug of
  the schema or the domain, not of the data a client can send.
- `DeliveryScope` gains `loadMany` and `saveMany`; `load`, `save` and `loadByProviderMessage` stay
  for the provider callbacks, which handle one message at a time.
- `deliverEach`, the per-message batch handler of #57.1, is gone: the worker hands each batch to
  `deliverMessages`, which reports a delivery that fails on its own through `onDeliveryFailed`.

## How it is proven

| Claim | Test |
| --- | --- |
| A batch of 1 or 50 rows writes two `UPDATE messages`, two `INSERT INTO message_events`, one `DELETE FROM outbox` and no `UPDATE outbox` | `delivery.postgres.test.ts`, "drains a claimed batch of %i rows with two UPDATE messages, two INSERT INTO message_events and one DELETE FROM outbox", counting the statements of the pool and of every client it checks out |
| A crash between the status commit and the ack loses nothing and repeats nothing | the same file, "leaves a batch sent and leased when its ack fails after the status commit, and acknowledges it once the lease ends, with no event lost or repeated" |
| Overlapping batches neither deadlock nor send twice | the same file, "never deadlocks nor sends a message twice when two workers deliver overlapping batches at once" |
| `loadMany` and `saveMany` behave alike in PostgreSQL and in memory | `test/contract/delivery-unit-of-work.contract.ts` |
| The per-delivery rules hold inside a batch | `test/unit/application/deliver-message-batch.test.ts` |
