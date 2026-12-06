# 0004. Delivery state machine with recorded events

- Status: accepted
- Date: 2026-12-06

## Context

A message passes through several hands before it is delivered: the API accepts it, the worker
queues and sends it, a provider accepts it and later reports it delivered, and at any point after
queuing it can fail. Retries, failover and status webhooks all depend on knowing where a message is
and how it got there. A status column that any code can set to any value lets two workers, or a late
provider report, put a message into a state it cannot be in (a delivered message failing, a rejected
one being sent), and leaves no trace of what happened in between.

## Options

1. **A state machine in the domain, with an event recorded for every transition.** `Message` holds
   its status privately; one method per move checks the move against a table and refuses an illegal
   one with a typed error; each move appends a `MessageEvent` (type, at, attempt, provider, reason).
2. **A plain status field**, validated by the callers (use cases, the worker) as they see fit.
3. **Event sourcing**: the events are the only record, and the status is folded from them on read.

## Decision

Option 1.

```
accepted -> queued -> sending -> sent -> delivered
   |          |   ^      |        |
   v          |   +------+        |
rejected      v          v        v
            failed     failed   failed
```

- `rejected` is reachable only from `accepted`: an opt-out or a channel with no route is known
  before the message is queued.
- `failed` is reachable from `queued` (the deadline passed while waiting), `sending` (a permanent
  error, attempts exhausted) and `sent` (a provider reports a bounce).
- `sending -> queued` is the retry. It is not on the forward path, but a retryable
  result has to put the message back in the queue for the next attempt; the event carries the
  attempt, the provider and the reason, so a retry is as visible as any other move.
- `delivered`, `failed` and `rejected` are final.
- Every event carries the number and the provider of the latest attempt (`null` before the first),
  which is what status webhooks and routing ("not the provider just tried") need.
- Time is passed in to every transition; the domain never reads a clock.

A plain field (option 2) spreads the rules over every caller and keeps no history. Event sourcing
(option 3) gives the history but makes every read a fold and every query on status harder in
PostgreSQL, for a service whose readers mostly want the current status.

## Consequences

- An illegal move is a bug or a race, and surfaces as `IllegalTransitionError` (code
  `illegal_transition`, with `from` and `to`) instead of corrupting the status.
- The persistence phase stores the status in a column and the events in their own table, written
  in the same transaction as the status change.
- Adding a status means changing the transition table, the methods and this record together.
