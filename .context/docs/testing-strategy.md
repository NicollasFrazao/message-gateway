---
type: doc
name: testing-strategy
description: Test layers, the integration database and coverage
category: testing
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Testing strategy

Vitest 5, three projects in `vitest.config.ts`:

| Project | Files | Needs | What it proves |
| --- | --- | --- | --- |
| `unit` | `test/unit/**/*.test.ts` | nothing | configuration parsing, the coverage gate itself (`test/unit/coverage-gate.test.ts`: `npm run gate` runs `test:coverage`, with 80% on all four metrics over `src/`), every domain rule (`test/unit/domain/`), the use cases on in-memory adapters (`test/unit/application/`), the HTTP conventions and routes over fakes (`test/unit/http/`), the repository contracts in memory, and a scan of `src/infrastructure/` for session state PgBouncer in transaction mode would lose (`test/unit/infrastructure/session-state.test.ts`) |
| `tooling` | `eslint-rules/*.test.mjs`, `scripts/*.test.mjs` | nothing | the local ESLint rules (RuleTester) and the context-surface script |
| `integration` | `test/integration/**/*.test.ts` | PostgreSQL, Redis | the migration runner, the schema constraints, the repository contracts in PostgreSQL, the rate limiter contract in Redis, and the HTTP routes wired as `src/api.ts` wires them |

`npm test` runs all three; `npm run test:coverage` adds the V8 coverage gate: **80% on lines,
branches, functions and statements** over `src/`. The entry points `src/api.ts`, `src/worker.ts`,
`src/migrate.ts`, `src/create-account.ts`, `src/maintenance.ts` and `src/smoke-aws.ts` are excluded: they only wire tested parts together and
start the process.

Every acceptance criterion of #10 (partitions, retention, the hot queries at scale, the connection
budget) is mapped to the test that proves it in
[ADR 0011](adr/0011-monthly-partitions-and-retention-by-dropping-partitions.md), "How it is proven".

## Support code

- `test/support/` — fakes shared by unit tests: `FakeClock`, `sequentialIds`, `predictableKeys`
  (`fakes.ts`); `InMemoryAccountRepository` and `InMemoryApiKeyRepository`, which count their lookups,
  and `InMemoryOptOutRepository` (`in-memory-repositories.ts`); `InMemoryMessageRepository`,
  `InMemoryIdempotencyStore`, `InMemoryOutbox` and `InMemorySubmissionUnitOfWork`, which stages a
  run's writes, applies them on success and holds idempotency locks per run, so a test can keep a key
  in flight in one run while it submits in another (`in-memory-submission.ts`); `newMessage` and
  `preparedResponse` (`messages.ts`); `InMemoryRateLimiter` (`in-memory-rate-limiter.ts`), the token
  bucket of the Redis script over an injected `Clock`; `InMemoryQueueStats`
  (`in-memory-queue-stats.ts`), the lag of an `InMemoryOutbox` on an injected `Clock`;
  `InMemoryMessageQueue` (`in-memory-message-queue.ts`), the drain of an `InMemoryOutbox` with the
  same consume loop as PostgreSQL, its claims kept in `outbox.drainState`;
  `InMemoryDeliveryUnitOfWork` (`in-memory-delivery.ts`), messages kept as `MessageSnapshot`s with
  their events, a run's saves staged and applied on success, runs taking turns as the row lock makes
  them; `ScriptedProvider` (`scripted-provider.ts`), a provider that answers from a script, then
  `accepted`, each `accepted` with the provider message id `${name}-${idempotencyKey}`, idempotent by key, logging every call (`calls`) and every real send (`sends`), with a
  `beforeAnswer` hook a test holds a call on; `FakeClock`,
  `ManualTimer` (waits end only on `fire()` or their signal; `waitingFor(ms)` resolves once a wait of
  that length is pending), `deferred()` and `nextTurn()` (`fakes.ts`); and `testApp({ unitOfWork?, accountRateLimit?, ipPolicy?, limiter?, metrics?, failClosed?, logger?, trustProxy?, queueStats?, maxQueueLagSeconds? })` (`http.ts`), the app over fakes,
  with both rate limits `UNLIMITED` unless the test names one, an empty outbox and a 60 s lag threshold,
  with the opt-out and message routes over the in-memory adapters and test-only routes that exercise
  a strict body, a domain error, an unexpected error and a leaking response.
- `test/contract/` — one list of cases per repository port (`account-repository.contract.ts`,
  `api-key-repository.contract.ts`, `opt-out-repository.contract.ts`,
  `message-repository.contract.ts` (including `listEvents` by `seq` and `list` newest first with
  each filter and the cursor), `idempotency-store.contract.ts` (with the `...Many` methods and namespaces), `outbox.contract.ts`,
  `message-batch-repository.contract.ts`,
  `submission-unit-of-work.contract.ts`: commit, rollback, the scope seeing its own writes, and a key
  held until the transaction ends; `delivery-unit-of-work.contract.ts`: an unknown message loads as
  `null`, a stored one with its status, attempts and last provider and no events, a save appends only
  the events not saved yet, and a run that throws commits nothing), and one for the `RateLimiter` port (`rate-limiter.contract.ts`:
  the burst, the refill capped at the burst, a cost above 1 taken whole and nothing taken by a refused
  consume, one bucket per key), and one for the `QueueStats` port (`queue-stats.contract.ts`: an empty
  outbox is 0 and 0, due rows give the count and the age of the oldest, future rows are left out, a
  snapshot is reused within the second and fresh after it; on PostgreSQL each case runs in a
  transaction it rolls back, over an outbox it empties, where `now()` stands still), and one for the
  `MessageQueue` port (`message-queue.contract.ts`: four consumers of concurrency 8 handle 200 rows
  exactly once, a crashed consumer's row is claimed again only once its lease expires and its late
  ack is a lost lease, `retry_later` and `release`, a `release` with a time that keeps the row from
  being claimed before it and counts no delivery, the graceful stop, a throwing handler, and the
  stats; on PostgreSQL each case gets a scratch database, `message-queue.postgres.test.ts`, and runs
  through PgBouncer too in `pgbouncer.test.ts`), and one for the `WebhookDeliveryQueue` port
  (`webhook-delivery-queue.contract.ts`: four consumers deliver 100 rows exactly once with one attempt
  row each, an expired lease is claimed again and the old token's verdict is a lost lease that records
  nothing, `settle` as `delivered`, `failed` and `cancelled`, `retry_later` and `release`, a row a
  webhook delete cancels while claimed stays `cancelled`, a settled row is never claimed again, the
  graceful stop and a throwing handler; on PostgreSQL, `webhook-delivery-queue.postgres.test.ts`, each
  case gets a scratch database). The queues' cases drive a `FakeClock` and a
  `ManualTimer`, so none sleeps. Its fixture's `advance(ms)` moves the fake clock in memory and sleeps
  on Redis, whose `TIME` is the clock; the rate limiter runs in memory in the unit runner and on Redis
  in `test/integration/redis-rate-limiter.test.ts`. The `BreakerStore` contract
  (`breaker-store.contract.ts`: closed when never recorded, opens at the threshold and half-opens at
  the cooldown's end, failures out of the window forgotten, a success while closed keeps the count, a
  half-open probe closes or reopens it, a late outcome while open changes nothing, one breaker per
  provider) passes the time in, so it runs on a fake clock in memory
  (`test/unit/breaker-store.in-memory.test.ts`) and on Redis
  (`test/integration/redis-breaker-store.test.ts`) alike. The `ProviderIdempotencyStore` contract
  (`provider-idempotency-store.contract.ts`: a claim and a claim still in flight, a settled send
  replayed long after the lease, a settle or release only once, a release giving the key to the next
  claim, takeover of an expired claim with the first holder fenced out, the same key apart per
  provider, and exactly one winner of five concurrent claims) passes the time in too, and runs in memory
  (`test/unit/provider-idempotency-store.in-memory.test.ts`) and on PostgreSQL
  (`test/integration/provider-idempotency-store.postgres.test.ts`). `test/unit/repositories.in-memory.test.ts` and
  `test/integration/repositories.postgres.test.ts` run every case with `it.each`, so the in-memory
  fakes the unit tests trust behave like PostgreSQL.
- `test/integration/http/setup.ts` — `integrationApp(pool, { cacheTtlMs?, clock?, queueStats?, maxQueueLagSeconds?, ... })` builds the app
  as `src/api.ts` does, with a `ConformantClient`; `clock` sets when opt-outs and messages are
  created, so a pagination test controls their order. Its `PostgresQueueStats` reads the shared
  outbox under a lag threshold of about ten years unless the test names one: nothing drains the
  outbox, and the contracts leave rows due on fixed past dates. The client accepts a documented response without a body
  (204, 304) only when the body is empty.

## Integration tests

- `test/integration/global-setup.ts` **drops and recreates** `<database>_test` next to the database
  in `DATABASE_URL`, and migrates it from `migrations/`. Every run starts from an empty schema, a
  broken migration fails the run at setup, and development data is never touched. CI uses a
  `services: postgres` container.
- The same setup reads `REDIS_URL` (default `redis://localhost:6379`), selects a **dedicated database
  index, 15**, runs `FLUSHDB` on it, and provides its URL as `redisUrl` (same form, `/15` or
  `?db=15`). Every run starts with no bucket, and database 0, where development buckets live, is
  never touched; a Redis shared with something else must leave database 15 to the tests.
  `testRedis()` (`helpers.ts`) opens a client on it; each test uses fresh keys.
- `integrationApp` pings a new `testRedis()` client in its readiness probe and quits it with the app,
  unless the test passes its own `redis` (the health test passes one on a dead socket). Its rate
  limiter is a `RedisRateLimiter` on that client. Every test file injects from `127.0.0.1`, so the IP
  policy is a generous one unless the test names its own (and then, a `remoteAddress` of its own);
  `newAccount(name, rateLimit?)` takes the account's policy, so a test that sends large batches gives
  its account one they fit in.
- Files run **one after another** (`fileParallelism: false`): they share one database.
- `DATABASE_URL` is PostgreSQL directly, as the setup creates and drops databases. When
  `PGBOUNCER_URL` is set too (`postgres://gateway:gateway@localhost:6432/gateway` with the docker
  compose), the setup provides it, pointed at the test database, as `pgbouncerUrl`, and
  `pgbouncerPool(size, database?)` (`helpers.ts`) opens a pool through it; unset, `pgbouncer.test.ts`
  is skipped. CI does not set it yet (TD-14).
- `testPool()` opens a pool on the test database; `withScratchDatabase(admin, work)` gives a test a
  brand-new empty database and drops it afterwards, for tests that need a schema of their own (the
  migration runner's). `createScratchDatabase(admin)` does the same for a file that keeps the
  database across several tests, and gives its `url` and a `drop()` for `afterAll`.
- The migration runner takes its folder as a parameter, so tests feed it temporary folders with
  ordered, failing or misnamed files instead of touching `migrations/`.
- A transaction's client runs one statement at a time: inside a unit of work, await each call in
  turn rather than `Promise.all` (pg deprecates concurrent queries on one client).
- Concurrency is tested for real: `Promise.all` over requests through the app, each on its own pool
  client, then assertions on the rows (`http/messages.test.ts`, 20 submissions with one key).

## OpenAPI conformance

Every HTTP integration test sends its requests through `ConformantClient`
(`test/integration/http/openapi-conformance.ts`), never `app.inject` directly. It reads the document
from `/v1/openapi.json` once, and for each response finds the operation and the status in the
document, checks the media type, and validates the body with Ajv (JSON Schema 2020-12, with
`ajv-formats`). An undocumented status or a body that does not match fails the test, so the document
cannot drift from the API.

## What each integration file covers

| File | Scenarios |
| --- | --- |
| `migrate.test.ts` | the repository's migrations on an empty database; nothing applied twice; three concurrent runs; name order and incremental runs; a failing file rolled back whole; a misnamed file refused |
| `schema-accounts.test.ts` | raw SQL against each constraint of `accounts` and `api_keys`: burst below the rate, rate 0, id and name lengths, a hash of 31 or 33 bytes, a duplicate hash, a key for an unknown account, a revocation before the creation |
| `schema-opt-outs.test.ts` | raw SQL against each constraint of `opt_outs`, including its primary key on `id` alone since 008 |
| `schema-partitions.test.ts` | on a scratch database migrated to 006 and seeded across several months, 007 keeps every row of `messages`, `message_events` and `outbox` (count and checksum per table), each in its month's partition, with partitions from the oldest month through the current month + 3 and empty default partitions; both tables partitioned by range on the message's creation time; the constraints and the trigger on the parents, no table left behind; a far-future row in the default partition (rolled back); the primary key of `opt_outs` on `id` and its unique key unchanged; `runMaintenance` on a clock six months ahead creates eight partitions, then finds them, and a row of month + 3 lands in its own partition, whose events the trigger still guards; a month with rows in the default partition is `blocked` run after run without failing; a table not partitioned by month is refused |
| `maintenance-retention.test.ts` | on scratch databases with eight months of history: retention 6 drops the three oldest months of both tables, events first, and keeps the six most recent, the months ahead and the default partitions (with a stray row in them); an opt-out two years old survives; a month with an `outbox` row is `referenced` and kept while the others go, and is dropped once the drain (`PostgresMessageQueue` with `deliverMessages`) has sent its message and acknowledged the row; a `messages` partition still referenced from `message_events_default` is `referenced`; a month whose table is locked is `locked` after a 50 ms `lock_timeout`; seven idempotency keys aged 1 h to 1000 h, batch size 2: five deleted in three batches, the two under 24 h kept; a run while another instance holds the lock is `busy`, then runs once it is released; of two concurrent runs exactly one runs; a failing run releases the lock |
| `hot-query-plans.test.ts` | on a scratch database seeded with `INSERT … SELECT generate_series` (100,000 messages over six months, half of them in one large account, with their events, 5,000 outbox rows of which 200 due, 20,000 opt-outs, 50,000 idempotency keys, 400 API keys) and `ANALYZE`d: each hot query runs once through its repository, which records the statement it sends; the `EXPLAIN (FORMAT JSON)` of that statement scans its expected index and reads no relation of 1,000 rows or more sequentially; every index of the tables they read is scanned by a hot query or carries a `COMMENT ON INDEX` saying why it stays; every index the plans name shows a scan made by the run in `pg_stat_user_indexes` |
| `schema-messages.test.ts` | raw SQL against every CHECK, foreign key and primary key of `messages`, `message_events`, `outbox` and `idempotency_keys` (a key violation on the partitioned tables names the partition's index), the indexes, and the trigger that refuses `UPDATE` and `DELETE` on `message_events` |
| `schema-message-batches.test.ts` | raw SQL against every CHECK of `message_batches` (1 to 1000 items, counts ≥ 0 adding up, one result per item, a jsonb array), its primary key and index, and the `namespace` and `resource_id` of `idempotency_keys` |
| `schema-provider-idempotency-keys.test.ts` | raw SQL against every CHECK of `provider_idempotency_keys` (the status, the provider name, the lengths, a claim window that is not later than its start, the provider message id only when `accepted` and the reason only when `permanent_error`), its primary key per provider, and a comment on the table and every column |
| `repositories.postgres.test.ts` | the repository contracts against PostgreSQL |
| `delivery.postgres.test.ts` | on a scratch database per case, `PostgresMessageQueue` with `deliverMessages` as `src/worker.ts` runs it (helpers in `delivery-fixture.ts`), on a `FakeClock` and a `ManualTimer`: a provider that fails once, then the message is `sent` with the events `accepted`, `queued`, `sending`, `queued`, `sending`, `sent`; three workers of concurrency 4 on 40 messages make one call per message and attempt; a crash after the `sent` commit, before the ack, ends with one provider call; a worker whose call hangs past its lease is taken over, the same key is sent again and the provider sends once, and its late verdict is a `lost_lease`; a shutdown deadline with a call in flight releases the row, leaves the message `sending`, and the next worker finishes it with one send; a message past its deadline fails as `expired` without a call; a slow e-mail provider at bulkhead limit 2 never has more than 2 calls in flight while all 10 SMS of a fast provider are sent, then its 6 e-mails are sent once each, released and never retried; four workers of concurrency 4 with a slow provider (limit 2), a failing one with a backup and a failing one alone, and breakers shared in memory, end every message `sent` or `failed` with one accepted send per sent message and no worker over the slow provider's limit (both drive the time with `untilDrainedAsTimePasses`, which moves the `FakeClock` and fires the timer, so released and retried rows come due); a claimed batch of 1 or of 50 rows, counted on a recording pool whose checked-out clients record too, writes two `UPDATE messages`, two `INSERT INTO message_events`, one `DELETE FROM outbox` and no `UPDATE outbox`; an outbox settle that fails once leaves three messages `sent` with their rows leased, and once the clock passes the lease they are acknowledged with one provider call each and their events unchanged, numbered without gap or repeat; two workers delivering overlapping batches of 30 messages at once, one in the opposite order, neither deadlock nor send a message twice ([ADR 0015](adr/0015-claimed-batches-with-grouped-delivery-writes.md)) |
| `pgbouncer.test.ts` | only with `PGBOUNCER_URL`: the admin console reports `pool_mode = transaction`; the idempotency store and submission unit of work contracts through PgBouncer; 20 concurrent submissions with one key through the app give one message and one outbox row; of two concurrent maintenance runs exactly one takes the lock, and a failing run releases it; `runMaintenance` on a pool of two, as `npm run maintenance` opens, on a scratch database migrated directly |
| `create-account.test.ts` | the stored `key_hash` is the SHA-256 of the key, and the key is nowhere in the table |
| `http/auth.test.ts` | a created key authenticates; missing, malformed and unknown keys get 401 + `WWW-Authenticate: Bearer`; a revoked key works until the 1 s TTL, then 401 |
| `http/account.test.ts` | `GET /v1/account` in snake_case; two keys see two accounts; a query parameter cannot name another account |
| `redis-breaker-store.test.ts` | the breaker store contract on Redis; a worker on another Redis client that never saw the primary's failures routes to the backup (`deliverMessages` over the in-memory unit of work); the key holds the domain's memory as JSON and does not expire; 40 failures recorded at once by two clients are all kept; after `SCRIPT FLUSH`, `record` still works through one `EVAL`; a client on a dead socket path, and a stored value that does not parse, reject with `BreakerStoreUnavailableError` |
| `redis-rate-limiter.test.ts` | the rate limiter contract on Redis; two limiters on two clients share one bucket; the key is prefixed and expires once the bucket would be full; after `SCRIPT FLUSH`, `consume` still works through one `EVAL`; a client on a dead socket path, and a script error, reject with `RateLimiterUnavailableError` |
| `http/rate-limit.test.ts` | two apps on one Redis exhaust an account's burst together, then 429 + `Retry-After`; invalid keys from one address get 429 with at most the IP burst of `findActiveByHash` calls; a limiter on a dead socket lets the request through with one `warn` and one count, or 503 + `Retry-After` when failing closed |
| `http/backpressure.test.ts` | empties the outbox first (every other read of it is per account); a submission below `MAX_QUEUE_LAG_SECONDS` is 201; with its outbox row back-dated past it by raw SQL, `POST /v1/messages` is 503 `queue_lagging` + `Retry-After` and `RateLimit`, while `GET /v1/messages` is 200; back-dated below it, 201 again. The stats run on a `FakeClock` moved past the 1 s cache between steps |
| `http/health.test.ts` | `/health/ready` 200 with `database` and `redis` up, 503 with a database that does not exist, 503 with `redis: down` on a dead socket; `/health/live` 200 either way |
| `http/openapi.test.ts` | the document is served without a key, and its schemas compile as JSON Schema 2020-12 |
| `http/opt-outs.test.ts` | the opt-out routes: idempotent creation, 404 across accounts, pagination, ETags |
| `http/messages.test.ts` | 20 concurrent submissions with one key give one message and one outbox row, each answer a 201 with the same bytes or a 409 with `Retry-After`; a replay after the commit is byte for byte with the same `Location`; another body is 422 `idempotency_key_reused`; no key 400, a key over 255 characters 422; an unknown property 422 with its pointer; an opted-out recipient 201 `rejected` without an outbox row; a schedule sets `available_at`; metadata and push data keys unchanged; 304; 404 across accounts |
| `http/message-batches.test.ts` | a batch of valid, invalid, replayed (a key of an earlier single submission) and opted-out items: the counts, each outcome, the pointers `/messages/1/recipient` and `/messages/5/idempotency_key`, read back through `Location` byte for byte, 304, `GET /v1/messages?batch_id=` listing exactly the created messages, a batch replay, a single submission replaying an item's key; the batch key apart from message keys, 422 for another body; 1001 items and none 422, no key 400; one `INSERT` per table for a batch of 50 (counted on `pg.Client.prototype.query`); 404 across accounts |
| `http/message-lists.test.ts` | events oldest first (`accepted` then `queued`; `accepted` then `rejected` with `opted_out`), a page at a time with `Link`, 304, 404 across accounts, a message-list cursor refused at `/cursor`; the message list newest first across three pages with no message twice and none of another account, without events, 304; each filter (`status`, `channel`, `batch_id`, `created_from` inclusive, `created_to` exclusive); 422 for `created_from >= created_to` at `/created_to` and for each invalid parameter. A ticking clock makes the creation times one second apart |
| `webhooks-end-to-end.test.ts` | the guarantee of #6, on a scratch database with one `FakeClock` for the API, the drain and the dispatcher: four webhooks registered through the API on one local `node:http` receiver (A always 2xx, B 503 once then 2xx, C 400, D deleted after the submissions' events); three messages through `POST /v1/messages`, naming none, [A, C] and [B, D]; the drain with `deliverMessages` and the signed provider callbacks; one delivery row per status event and receiving webhook, none duplicated (`GROUP BY event_id, webhook_id HAVING count(*) <> 1` empty) and none missing (the set and the count); the dispatcher in rounds past B's backoff, then a final round past the 24-hour window that claims nothing, leaves nothing `pending`: A `delivered`, B `delivered` with 2 attempts, C `failed` `http_400`, D `cancelled` `webhook_deleted`; every delivered body verifies with `verify`; with C switched to 2xx, `POST .../attempts` on a failed delivery and one more round deliver it with `attempts = 2` and two attempt rows |

## Writing a new test

Arrange, act, assert, separated by blank lines. Assert on responses and on database state, not on
internals. Inject fakes through the parameters the code already takes (`buildApp`'s dependencies,
the use cases' ports, the migrations folder) rather than mocking `pg`. Integration tests that write
rows use fresh UUIDs, since every file shares the test database. Literal values are fine in tests (`no-magic-numbers` is
off there).
