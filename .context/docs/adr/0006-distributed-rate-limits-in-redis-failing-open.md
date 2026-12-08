# 0006. Distributed rate limits in Redis, failing open

- Status: accepted
- Date: 2026-12-08

## Context

Every account has a rate limit, `perSecond` and `burst` (`src/domain/account.ts`, stored in
`accounts`), and the submission routes must enforce it (#33). The API runs as several stateless
replicas behind a load balancer, so a limit counted in each process's memory would let an account
submit `replicas × burst` at once, and a different amount on each deploy. The count has to live
somewhere every replica shares, and it is consulted on every submission, so it sits on the request
path: its latency is the API's latency, and its outage is a question the API must answer.

## Options

1. **Token buckets in Redis, one Lua script per consume, Redis `TIME` as the clock.** The script
   reads the bucket, refills it, takes the cost or refuses, and writes it back, atomically.
2. **Token buckets in PostgreSQL**: a row per account, `SELECT ... FOR UPDATE` and an `UPDATE` per
   request.
3. **A fixed window counter in Redis** (`INCR` and `EXPIRE` per second).
4. **In-process buckets**, divided by the number of replicas.

## Decision

Option 1, behind a `RateLimiter` port, **failing open** when Redis does not answer.

```
RateLimiter.consume(key, cost, policy) -> { allowed, remaining, resetSeconds, retryAfterSeconds }
                                        | throws RateLimiterUnavailableError

EVALSHA token_bucket 1 rate_limit:<key> burst perSecond cost      (EVAL on NOSCRIPT)
  now    = TIME, in microseconds
  tokens = min(burst, tokens + (now - ts) * perSecond)            a new key starts full
  cost <= tokens ? take it, allowed : take nothing, refused
  HSET tokens, ts = now; PEXPIRE until the bucket would be full
```

- **Not PostgreSQL** (option 2): a row lock per submission serialises every request of an account
  on the database that also holds the submission's transaction, and adds a write to every request,
  accepted or not. The limit is a counter, not a record: losing it loses nothing that matters.
- **A token bucket, not a fixed window** (option 3): the account's limit is already stated as a rate
  and a burst, which is a token bucket; a fixed window lets twice the limit through across a window
  boundary.
- **Not in process** (option 4): the limit would change with the number of replicas and drift as they
  start and stop.
- **One script**: the read, the refill and the write happen in one atomic step, with no `WATCH`
  retry loop, and in one round trip. It is sent by its SHA-1 (`EVALSHA`); when Redis does not hold it
  (a restart, a failover, `SCRIPT FLUSH`) the adapter sends the text once with `EVAL`, which caches
  it again.
- **Redis `TIME`, not the caller's clock**: every replica refills a bucket from the same clock, so a
  replica whose clock runs ahead cannot hand out tokens early, and a clock stepping back refills
  nothing rather than taking tokens away.
- **The key expires once the bucket would be full**, when it holds nothing a new bucket would not, so
  idle accounts cost no memory.
- **Failing open.** Every Redis failure (no connection, a timeout, an error reply) becomes one error,
  `RateLimiterUnavailableError`, and the caller lets the request through and logs it. The limit
  protects the gateway and the providers from a client sending too much; it is not what makes a
  submission correct, which the outbox and the idempotency keys do in PostgreSQL. Refusing every
  submission because a counter is unreachable would turn a Redis outage into a full API outage.
- **Fail fast.** The client (`createRedis`) waits at most 1 s to connect, 500 ms for a reply, and
  through one reconnection of at most 500 ms, then gives up, and keeps reconnecting in the
  background. A Redis outage costs a submission a few hundred milliseconds, not a hung request.

## Consequences

- A new dependency to run: `redis:7-alpine` in `docker-compose.yml`, `REDIS_URL` (`redis://`,
  `rediss://` or `unix:///path?db=N`), and a Redis service for the integration tests in CI.
- `GET /health/ready` gains a `redis` probe, so an operator sees an outage. Readiness answers 503
  while Redis is down even though submissions still pass: a load balancer that follows it stops
  routing to every replica at once, so a deployment that wants the fail-open behaviour end to end
  must not take replicas out of rotation on the `redis` check alone.
- While Redis is down, or after it loses its data, accounts are unlimited or start with a full
  bucket: the limit is best effort, never a guarantee.
- The application depends on the `RateLimiter` port only; `ioredis` is imported only under
  `src/infrastructure/` (a dependency-cruiser rule). The unit tests use an in-memory twin of the
  bucket over a fake clock, and one contract suite runs on both.
- This record covers the limiter. Enforcing it on the routes (the cost of a batch, the `429` and its
  headers) and logging the fail-open path land in the next sub-issues of #33.

## Amendment (2026-12-08, #45)

Enforcing the limit on the routes kept the decision and added two details:

- **Failing open is the default, not the only mode.** `RATE_LIMIT_FAIL_CLOSED=true` answers a 503
  `rate_limiter_unavailable` with `Retry-After: 1` instead, for a deployment that prefers refusing to
  being unlimited. Either way, each request on which the limiter did not answer is logged once at
  `warn` and counted through a `Metrics` port (`rate_limiter_unavailable`), and no other bucket is
  asked about it, so an outage costs a request one timeout, not two.
- **Two buckets, not one.** Besides the account's bucket (`account:<id>`, the account's policy, a
  batch costing one token per message), every authenticated route has a bucket per client IP
  (`ip:<address>`, `IP_RATE_LIMIT_PER_SECOND` / `IP_RATE_LIMIT_BURST`), consumed before the API key is
  looked up, so guessing keys is limited too. Both are the same limiter and the same script.

Where the hooks run and what the headers say: architecture.md, "Rate limits", and
api-conventions.md, "Rate limits".
