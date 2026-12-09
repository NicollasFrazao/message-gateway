# 0013. Circuit breakers shared in Redis, failing open

- Status: accepted
- Date: 2026-12-09

## Context

Delivery tries the providers of a channel in the order of its route plan, and moves past the one
just tried when an attempt fails (#66). That alone keeps sending every new message to a provider
that is down: each one pays a failed attempt, and a backoff, before it reaches the next provider. The
domain already has a per-provider `CircuitBreaker` (closed, open after `failureThreshold` failures
within `windowMs`, half-open after `cooldownMs`, where one probe decides) and `nextProvider` skips
the providers whose breaker refuses a call (#5). What was missing is where the breakers live.

Workers run as several replicas. A breaker in each worker's memory opens only after that worker has
seen the failures itself, so with *n* workers a dead provider takes *n* times the threshold in failed
attempts before every worker routes around it, and every restart forgets it. The breakers have to
be shared, and they are read on every delivery, so their store is on the delivery path: its outage is
a question delivery must answer.

## Options

1. **A breaker per provider in Redis, changed by one Lua script per outcome**, read with one `MGET`
   per route plan, the time passed in by the worker.
2. **A row per provider in PostgreSQL**, read and updated with `SELECT ... FOR UPDATE`.
3. **In-process breakers**, one set per worker.

## Decision

Option 1, behind a `BreakerStore` port, **failing open**: while Redis does not answer, every
breaker counts as closed.

```
BreakerStore.read(plan)                     -> Map<provider, CircuitBreaker>   (closed when never recorded)
BreakerStore.record(provider, outcome, now) -> void                            outcome: success | failure
                                            | throws BreakerStoreUnavailableError

circuit_breaker:<provider> = {"kind":"closed","failuresAt":[ms, ...]} | {"kind":"open","openedAt":ms}

EVALSHA record 1 circuit_breaker:<provider> outcome now threshold windowMs cooldownMs   (EVAL on NOSCRIPT)
  half_open = open and now - openedAt >= cooldown
  success:  half_open -> DEL (closed);                      otherwise nothing
  failure:  half_open -> open at now;  open -> nothing;
            closed    -> failures within the window + now; open at now when they reach the threshold
```

- **The stored value is the domain's memory** (`BreakerMemory`): `RedisBreakerStore.read` rebuilds
  each breaker with `CircuitBreaker.restore`, so the state a worker routes by is computed by the
  domain, never by the adapter. The script repeats the domain's two transitions; the contract suite
  runs the same cases on the Redis store and on an in-memory store that uses the domain itself, so a
  drift between them fails a test.
- **One script per outcome**: two workers recording at once never lose an outcome, with no `WATCH`
  retry loop, in one round trip, cached by its SHA-1 like the rate limiter's (ADR 0006).
- **The worker's clock, not Redis `TIME`.** Unlike a token bucket, which refills continuously and is
  read on the API's request path, a breaker's windows and cooldowns are tens of seconds, far above any
  clock skew between workers, and the domain's state is a function of the time it is read at. Passing
  the time in keeps the domain the single source of the arithmetic and lets every test, on Redis too,
  run on a fake clock. A late outcome, from a call that started before the breaker opened, changes
  nothing, which also absorbs a small skew.
- **The key never expires.** There is one per provider, a handful in all, and an open breaker must
  outlive its cooldown to be half-open rather than closed.
- **What counts.** A `transient_error`, a `timeout` or a provider that throws is a failure. An
  `accepted` is a success, and so is a `permanent_error`: it is about the message (a recipient that
  does not exist), and the provider did answer it. A `rate_limited` answer records nothing, since
  nothing was attempted.
- **When every breaker is open**, delivery starts no attempt, so none is counted against the message,
  and answers `retry_later` at the earliest end of a cooldown, when a probe can go through.
- **Not PostgreSQL** (option 2): a locked row per provider would serialise every delivery of the
  fleet on a handful of rows, in the database that holds the deliveries' own transactions. The
  breakers are a cache of recent health, not a record: losing them loses nothing that matters.
- **Not in process** (option 3): see the context; the cost of a dead provider would grow with the
  number of workers.
- **Failing open.** Every Redis failure (no connection, a timeout, an error reply, a stored value
  that does not parse) becomes one error, `BreakerStoreUnavailableError`. Delivery then routes as if
  every breaker were closed, reports it to the worker (logged at `warn`), and does not fail the
  delivery for an outcome it could not record. The breakers spare a sick provider and the messages
  the wasted attempts; they are not what makes delivery correct, which the outbox, the retries and
  the idempotency keys do. Stopping every delivery because Redis is down would turn a Redis outage
  into a delivery outage, so the fallback is the routing that existed before the breakers: the plan's
  order and the failover past the provider just tried.

## Consequences

- The worker now opens a Redis client (`createRedis`, `REDIS_URL`), as the API does, and closes it
  on shutdown. The settings are the same for every provider: `CIRCUIT_BREAKER_FAILURE_THRESHOLD`
  (5), `CIRCUIT_BREAKER_WINDOW_MS` (30 s) and `CIRCUIT_BREAKER_COOLDOWN_MS` (30 s).
- A delivery that starts an attempt reads the breakers inside its first transaction, after the
  message is loaded and locked, as the route plan depends on the message's channel. While Redis is
  down, that read holds the transaction open for as long as the client takes to give up (a few
  hundred milliseconds, at most about a second, ADR 0006), and each outcome costs one more timeout
  outside any transaction. A Redis outage slows delivery; it does not stop it.
- While Redis is down, or after it loses its data, every breaker is closed: a provider that is down
  gets new attempts again until the failover moves past it, as before this record.
- Several workers may probe a half-open breaker at the same moment; the first outcome recorded
  decides, and the others change nothing or count towards the next window. A probe is a hint, not a
  lock.
- `ioredis` stays under `src/infrastructure/` only; the script runner (`redis-script.ts`) is shared
  by the rate limiter and the breakers.
