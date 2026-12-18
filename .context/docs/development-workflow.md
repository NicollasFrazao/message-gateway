---
type: doc
name: development-workflow
description: Setup, day-to-day commands and step-by-step recipes
category: workflow
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Development workflow

The rules are in [development-conventions.md](development-conventions.md); this file is the how.

## Setup

Requirements: Node.js 22, and Docker for PostgreSQL 16 and Redis 7 (or both reachable some other way).

```bash
npm ci                         # also installs the git hooks (husky, via "prepare")
docker compose up -d --wait    # PostgreSQL 16 on localhost:5432 (user/password/db: gateway), PgBouncer on 6432, Redis 7 on 6379
npm run migrate                # applies migrations/ to the development database, directly on 5432
npm run maintenance            # partitions ahead, retention, idempotency key and delivered webhook delivery expiry; safe to rerun
npm run account:create -- --name "Acme"   # prints an API key, once
npm run start:api              # http://localhost:3000/health/ready
npm run start:worker           # the worker process, in another terminal
```

Configuration comes from the environment, read once by `loadConfig` (`src/config.ts`); the full list
is in [architecture.md](architecture.md#configuration). An invalid value fails at startup, naming the
variable.

The simulated providers report `delivered` or `failed` only when they have a callback secret, and the
API and the worker must share it. To see status callbacks locally, export a development secret for
each provider in both terminals before starting them (any value of at least 32 characters; never a
real one), for example
`export PROVIDER_SMS_PRIMARY_CALLBACK_SECRET=development-sms-primary-callback-secret`. The worker
calls back `CALLBACK_BASE_URL`, `http://localhost:<PORT>` by default.

The API, the worker, maintenance and `account:create` connect through PgBouncer in transaction mode
(`DATABASE_URL`, default `localhost:6432`); `npm run migrate` connects to PostgreSQL directly
(`MIGRATION_DATABASE_URL`, default `localhost:5432`), because the runner's session advisory lock does
not survive transaction pooling. Each process opens a fixed pool (`API_DATABASE_POOL_SIZE`,
`WORKER_DATABASE_POOL_SIZE`); before raising one or adding replicas, check the connection budget in
[architecture.md](architecture.md#connection-budget-and-pgbouncer). Without PgBouncer, set only
`DATABASE_URL` to PostgreSQL: migrate falls back to it.

The integration tests take `DATABASE_URL` as PostgreSQL directly (they create and drop databases).
To run them through PgBouncer as well, set `PGBOUNCER_URL`:

```bash
PGBOUNCER_URL=postgres://gateway:gateway@localhost:6432/gateway npm run test:integration
```

Redis holds the rate limit buckets. The API starts without it (the limits fail open,
[ADR 0006](adr/0006-distributed-rate-limits-in-redis-failing-open.md)), but `/health/ready` answers 503
and the integration tests need it. A Redis on a Unix socket, with no TCP port, is a `unix://` URL with
an optional database index:

```bash
REDIS_URL='unix:///var/run/redis/redis.sock?db=2' npm run start:api
```

## Day to day

| Task | Command |
| --- | --- |
| The whole gate, in the CI order | `npm run gate` |
| Unit tests only, no database | `npm run test:unit` |
| Integration tests (PostgreSQL and Redis up) | `npm run test:integration` |
| Local ESLint rules and scripts | `npm run test:tooling` |
| Everything, with the coverage gate | `npm run test:coverage` |
| One file | `npx vitest run test/unit/config.test.ts` |
| Fix what ESLint can fix | `npx eslint . --fix` |
| Layer rules | `npm run check:architecture` |
| Unused files, exports, dependencies | `npm run check:unused` |
| Lint the OpenAPI document | `npm run lint:openapi` |
| Regenerate the agent surfaces | `npm run export:context` |
| Run maintenance once: partitions ahead, retention, key expiry (idempotent; the worker runs it hourly) | `npm run maintenance` |
| Check the real AWS providers end to end, by hand: one e-mail and one SMS, each `MessageId` printed (needs AWS credentials, costs a message, never in CI; see the README's "Real providers on AWS") | `npm run smoke:aws -- --email <provider>:<verified address> --sms <provider>:<verified number>` |

Before committing, the full gate in [development-conventions.md](development-conventions.md#quality-gate).

## Recipe: a schema change

1. A new file `migrations/NNN_description.sql`, the next free number; never edit an applied one.
2. Put the guards in the schema (`NOT NULL`, `CHECK`, `UNIQUE`, foreign keys) and test each one in
   `test/integration/` with raw SQL that tries to break it.
3. The integration suite recreates its database each run, so `npm run test:integration` applies it;
   `npm run migrate` applies it to the development database.
4. A migration that moves rows (as `007_partition_messages_by_month.sql` does) is tested on a scratch
   database migrated up to the file before it and seeded, then migrated the rest of the way, comparing
   each table's count and checksum (`test/integration/schema-partitions.test.ts`).
5. A new table partitioned by month gets its constraints on the parent, a default partition, and an
   entry in `MONTHLY_PARTITIONED_TABLES` so `npm run maintenance` keeps its months ahead
   ([ADR 0011](adr/0011-monthly-partitions-and-retention-by-dropping-partitions.md)).

## Recipe: a new route

1. Domain rules first, with unit tests in `test/unit/`.
2. A use case in `src/application/`, with the ports it needs.
3. The adapter in `src/infrastructure/`, wired in `src/api.ts` (or `src/worker.ts`).
4. The route in `src/http/routes/`, registered with `routes.add` and strict camelCase zod schemas
   ([api-conventions.md](api-conventions.md#adding-a-route)); it receives the use case, never the pool.
5. Integration tests through the `ConformantClient`, `npm run lint:openapi`, then the endpoint in
   the README.

## Recipe: a pull request

Branch from `master` with a prefix (`feat/`, `fix/`...), commit in Conventional Commits, run
`npm run gate`, open the PR with the template filled in with results, and `Closes #N` in English.
