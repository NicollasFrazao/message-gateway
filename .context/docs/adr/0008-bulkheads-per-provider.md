# 0008. Bulkheads per provider

- Status: accepted
- Date: 2026-12-09

## Context

A worker handles up to a fixed number of deliveries at once, the concurrency of its drain. Every
delivery of every channel shares those slots. A provider that slows down, with calls that take
seconds instead of tens of milliseconds, keeps each of its deliveries in a slot for that long, and
the drain keeps claiming more of its messages, since they are due like any other. Within a short
while the slow provider holds every slot of the worker, and the messages of providers that answer
quickly wait behind it: one sick provider becomes an outage of every channel.

The circuit breakers (ADR 0013) do not cover this. A breaker counts failures, and a slow call that
ends up succeeding is not one; a provider that answers in five seconds, every time, never opens its
breaker. What is missing is a bound on how much of a worker one provider may hold, whatever its calls
answer.

## Options

1. **A bulkhead per provider in each worker**: a count of the calls in flight to each provider, with
   a limit per provider, checked before the attempt is started; a delivery that finds its provider at
   the limit gives its row back to the queue, with a short delay, before any status change.
2. **A bulkhead per provider shared by the fleet in Redis**, like the breakers: a counter per
   provider, taken and given back with a script around each call.
3. **A drain per provider**: each worker claims for each provider separately, with a concurrency of
   its own.
4. **Shorter call timeouts** only, so a slow call fails sooner.

## Decision

Option 1, with the worker's global in-flight limit as the drain's concurrency.

```
WORKER_MAX_IN_FLIGHT            -> consume({ concurrency })     every delivery of the worker
PROVIDER_<NAME>_CONCURRENCY     -> Bulkheads(limits)            the calls to that provider, in the worker

deliverMessage(claim)
  transaction 1   ... nextProvider -> provider        (or the provider of a sending message)
                  bulkheads.tryAcquire(provider)
                    null  -> COMMIT, nothing saved; release at now + BULKHEAD_RETRY_DELAY_MS
                    slot  -> startAttempt; save; COMMIT
  provider.send; BreakerStore.record
  slot.release()                                      (also in a finally, on every other way out)
  transaction 2   ...
```

- **The check comes before the status change.** The slot is taken inside the first transaction,
  after the provider is chosen and before the message moves to `sending`, so a message turned away is
  left exactly as it was: still `queued`, no attempt counted, no event recorded. The verdict is
  `release` with a time, `now + 200 ms` in the worker, which ends the claim without counting a
  delivery and makes the row due again soon. The `DeliveryVerdict` `release` gained an optional `at`
  for this; without one, as at shutdown, a released row stays due as it was.
- **The message waits for its provider; it does not fail over.** A full bulkhead says the provider
  is busy, not that it is unwell, and the route plan's order is a preference the account relies on
  (a cheaper or better provider first). Failing over would also move the slow provider's load onto
  the backup at the backup's expense. The breakers decide when a provider is unwell enough to route
  around.
- **The slot covers the call.** It is given back once the provider has answered or thrown and the
  outcome is recorded on its breaker, before the second transaction, so the limit bounds the calls in
  flight and not the database work around them. A `finally` gives it back on every other way out (a
  failed commit, a provider that throws, a provider that is not configured); giving a slot back twice
  gives back nothing.
- **Per worker, in memory** (not option 2). A bulkhead protects the worker's own slots, which are a
  per-worker resource, so a per-worker count is the right scope, and it costs no I/O on the delivery
  path and has no failure mode of its own. A fleet of *n* workers may have *n* times a provider's
  limit in flight to it; a fleet-wide cap on a provider's load is what the provider's rate limit
  (`rate_limited`, retried at its `retryAt`) is for.
- **Not a drain per provider** (option 3). The provider of a message is known only after its route
  plan and breakers are read, inside the delivery: the outbox does not know it, and a claim cannot
  filter by it. Separate drains would also multiply the polls of the database by the number of
  providers.
- **Not timeouts alone** (option 4). A timeout bounds one call, not how many slots a provider holds
  at once; a provider answering just under it still takes every slot.
- **Defaults.** `WORKER_MAX_IN_FLIGHT` is 16, as `WORKER_CONCURRENCY` was; it replaces that
  variable, which is now refused at startup so a deployment still setting it does not silently run
  with the default. `PROVIDER_<NAME>_CONCURRENCY` is 8 for every provider: half the worker, so one
  hung provider leaves at least half of the slots to the others. A limit at or above
  `WORKER_MAX_IN_FLIGHT` turns the provider's bulkhead off in effect.

## Consequences

- A slow provider makes its own messages wait, in the queue rather than in the worker's slots, while
  the other providers' messages keep flowing. Its messages are claimed, turned away and released
  every 200 ms or so while it stays at its limit: a claim and a release statement each, a small cost
  on the database for a provider in trouble, and none for one that is not.
- A message turned away is not delayed by a backoff and does not use an attempt, so a provider that
  is only slow never makes its messages fail as `attempts_exhausted`. Its deadline,
  `MESSAGE_TTL_SECONDS`, still applies: a message kept waiting past it fails as `expired`.
- The global limit still bounds the worker: the slots a provider cannot take go to the others, and a
  worker whose every due message is for a provider at its limit idles until a slot frees or another
  message is due.
- A released row's `available_at` moves to the end of its wait, so the claim, earliest due first,
  orders it after the rows that came due before then: a waiting message gives up its place in the
  queue to the other providers' messages, which is the point.
- `WORKER_CONCURRENCY` is gone: a deployment that set it must rename it to `WORKER_MAX_IN_FLIGHT`.
