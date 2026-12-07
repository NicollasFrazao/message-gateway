---
type: doc
name: architecture
description: Layers and their import rules, composition roots, configuration and the database
category: architecture
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Architecture

A Node.js service in two processes over one PostgreSQL 16 database: the **API** accepts requests,
the **worker** delivers messages. PostgreSQL is the source of truth for messages, the outbox and
idempotency keys; neither process holds state between requests or jobs, so both scale by running
more replicas ([ADR 0002](adr/0002-transactional-outbox-in-postgresql.md)).

## Layers

```
src/
  domain/          the message model, its states and rules                  imports nothing
  application/     use cases and the ports (interfaces) they need            imports domain
  infrastructure/  pg pool, database probe, migration runner, repositories   imports application, domain, packages
  http/            Fastify app, routes, zod request schemas                  imports application, domain, packages
  worker/          the outbox drain loop and its scheduling                  imports application, domain, packages
  config.ts        environment variables, validated with zod                 imports zod
  api.ts           composition root of the API process                       imports everything it wires
  worker.ts        composition root of the worker process                    imports everything it wires
  migrate.ts       entry point of `npm run migrate`                          imports config, infrastructure
  create-account.ts entry point of `npm run account:create`                  imports everything it wires
```

See "What exists today" below for what each layer holds so far. The rules below hold for every
layer, empty ones included.

### Layer rules

Checked by `npm run check:architecture` (dependency-cruiser, `.dependency-cruiser.cjs`):

| Rule | Why |
| --- | --- |
| `domain-imports-nothing` | The message rules are testable in microseconds and cannot depend on I/O by accident. |
| `application-imports-only-domain` | Use cases depend on interfaces (ports), so persistence, providers and time are swappable and visible in one place. |
| `adapters-do-not-import-each-other` | `src/http/` and `src/worker/` reach `src/infrastructure/` only through what the composition roots `src/api.ts` and `src/worker.ts` hand them. |
| `config-only-in-composition-roots` | The environment is read in one place, once, at startup. The roots are `src/api.ts`, `src/worker.ts`, `src/migrate.ts` and `src/create-account.ts`. |
| `no-circular` | A cycle makes module load order matter. Type-only imports count too. |
| `no-orphans`, `not-to-unresolvable`, `no-dev-dependencies-in-src`, `src-does-not-import-tests` | Dead modules, broken imports, production code that needs a devDependency, and tests leaking into the build. |

## What exists today

| Layer | Holds |
| --- | --- |
| `src/domain/` | The rules of delivery and the account, as pure code (below) |
| `src/application/` | The ports and the account use cases (below) |
| `src/worker/` | Nothing yet: the outbox drain lands in a later phase |
| `src/infrastructure/` | The `pg` pool, the database probe, the migration runner, the PostgreSQL repositories, and the `node:crypto` adapters (`crypto-key-generator.ts`) and the system clock |
| `src/http/` | The Fastify app, the API conventions and the routes (below) |

### The domain

Pure TypeScript: no I/O, no clock (time is a parameter), no randomness (a random source is a
parameter), no package. Every refusal is a `DomainError` subclass with a stable `code`.

| Module | What it holds |
| --- | --- |
| `channel.ts` | `Channel`: `email`, `sms`, `push` |
| `recipient.ts` | `EmailAddress` (domain lower-cased, at most 254 characters), `PhoneNumber` (E.164, separators stripped), `DeviceToken` (32 to 4096 of `[A-Za-z0-9:_-]`) |
| `content.ts` | E-mail, SMS and push content with named limits; `countSmsSegments` for GSM-7 and UCS-2 |
| `string-map.ts` | The flat, size-limited string map behind message metadata and push data |
| `message.ts` | `Message`, its factory and the delivery state machine, which records a `MessageEvent` per transition ([ADR 0004](adr/0004-delivery-state-machine-with-recorded-events.md)) |
| `routing.ts` | `RoutePlan` per channel and `nextProvider`, which skips open breakers and the provider just tried |
| `circuit-breaker.ts` | `CircuitBreaker`, an immutable value: closed, open, half-open |
| `retry-policy.ts` | Result classification, exponential backoff with full jitter, attempts and the `expiresAt` deadline |
| `fingerprint.ts` | `messageFingerprint`, the idempotency fingerprint of a normalised message |
| `account.ts` | `Account` (`id`, trimmed `name`, `rateLimit` with `perSecond` and `burst`) and `DEFAULT_RATE_LIMIT`; `Account.create` checks the same rules as the `accounts` CHECKs |
| `errors.ts` | `DomainError` and its typed subclasses |

### The application

Imports only the domain: no package and no Node built-in, so randomness, hashing, ids and time come
through ports.

| Module | What it holds |
| --- | --- |
| `ports.ts` | `AccountRepository` (`create`, `findById`), `ApiKeyRepository` (`create`, `findActiveByHash`, `revoke`), `Clock`, `IdGenerator`, `KeyGenerator` (random secret, SHA-256) |
| `errors.ts` | `ApplicationError` with a stable `code`: `unauthenticated`, `not_found` |
| `api-key.ts` | The key format: `mgw_` and 32 random bytes in base64url; the 12-character display prefix |
| `create-account.ts` | `createAccount`: the account, its first key, and the key in clear once |
| `authenticate.ts` | `Authenticator`: key → account id, with the TTL cache (see [security.md](security.md)) |
| `get-account.ts` | `getAccount`: the account by id, or `not_found` |

### The HTTP layer

The conventions every route inherits are in [api-conventions.md](api-conventions.md); the modules:

| Module | What it holds |
| --- | --- |
| `app.ts` | `buildApp({ authenticator, getAccount, probes, requestIds, logger?, extraRoutes? })` |
| `http-constants.ts` | Status codes, header names and media types, by name |
| `problem.ts` | The problem schema, `HttpProblem`, and the error and not-found handlers |
| `request-id.ts` | `genReqId` from `X-Request-Id` or a new id, and the echo on every response |
| `case.ts` | Deep snake_case ⇄ camelCase, and JSON Pointers |
| `validation.ts` | The zod validator and serializer compilers, the JSON-only body parser, the `Accept` check |
| `auth.ts` | The Bearer `onRequest` hook on `/v1/` |
| `openapi.ts` | `RouteRegistry`: registers routes and writes the OpenAPI 3.1 document |
| `routes/` | `health.ts`, `account.ts`, `openapi.ts` |

## Composition roots

- `src/api.ts` reads the configuration, opens the pool, builds the repositories, the
  `Authenticator` (with `API_KEY_CACHE_TTL_SECONDS`) and the `database` probe, hands them to
  `buildApp`, and listens on `PORT`. The HTTP layer never imports the pool or `node:crypto`: it
  receives functions and objects that implement the application's ports.
- `src/create-account.ts` is the entry point of `npm run account:create -- --name <name>`: it parses
  `--name` with `node:util` `parseArgs`, wires the PostgreSQL repositories and the crypto adapters
  into `createAccount`, prints the account id and the key once, and closes the pool. Like the other
  roots it is excluded from coverage (its parts are tested), a knip entry point (knip finds it through the `account:create` script, so `knip.json` does not
  repeat it), and part
  of dependency-cruiser's `COMPOSITION_ROOTS`, so it may import `src/config.ts` and nothing imports it.
- `src/worker.ts` reads the configuration, opens the pool, checks the database and stays up until
  `SIGINT` / `SIGTERM`. The outbox drain is wired here when it lands.
- Both close the pool on `SIGINT` and `SIGTERM`.

## Configuration

`src/config.ts` is the single place that reads `process.env`, through `loadConfig()`, with a zod
schema. Every invalid variable is reported at once and stops the process at startup.

| Variable | Default | Rule |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://gateway:gateway@localhost:5432/gateway` (docker compose) | a `postgres://` or `postgresql://` URL |
| `PORT` | `3000` | integer, 1 to 65535 |
| `LOG_LEVEL` | `info` | `trace`, `debug`, `info`, `warn`, `error`, `fatal` or `silent` |
| `API_KEY_CACHE_TTL_SECONDS` | `30` | integer ≥ 0; how long an API key lookup is reused, `0` turns the cache off |

An empty variable counts as unset.

## Database

- Schema changes are files `migrations/NNN_description.sql`, applied by `npm run migrate`
  (`src/infrastructure/migrate.ts`) in name order, **each in its own transaction**, under a
  PostgreSQL **advisory lock** so two processes starting together never apply a file twice.
- Each applied file is recorded in `schema_migrations` in the same transaction as the file. The table
  is created by `001_init.sql` itself; before it exists, the runner treats every file as pending.
- A `.sql` file with another name shape is refused before anything runs. An applied migration is
  never edited; a change is a new file.
- The pool fails a checkout after 5 seconds, so `GET /health/ready` answers 503 promptly when the
  database is unreachable instead of hanging.

| Table | Migration | Holds |
| --- | --- | --- |
| `accounts` | `002_accounts.sql` | `id` (1 to 128 characters), `name` (1 to 200 after trimming), `rate_limit_per_sec` > 0, `burst` ≥ `rate_limit_per_sec`, `created_at` |
| `api_keys` | `003_api_keys.sql` | `id`, `account_id` → `accounts`, `key_hash` (32 bytes, unique), `key_prefix`, `created_at`, `revoked_at` (≥ `created_at`), indexed by `account_id` |
| `opt_outs` | `004_opt_outs.sql` | `id` (1 to 128 characters), `account_id` → `accounts`, `channel` (`email`, `sms`, `push`), `recipient` (normalised, 1 to 4096 characters, trimmed), `created_at`; primary key `id`, unique (`account_id`, `channel`, `recipient`), indexed by (`account_id`, `channel`, `created_at`, `id`) |

`accounts` and `api_keys` are small, so they keep a plain primary key and are not partitioned.
`opt_outs` is not partitioned either, and stays out of #10's partitioning: it holds at most one row
per account, channel and recipient, so it is bounded, and PostgreSQL requires every unique constraint
on a partitioned table to include the partition key, which would let `UNIQUE (account_id, channel,
recipient)` admit a second opt-out for the same recipient. The large tables (messages, events, outbox)
carry `created_at` in their primary key, ready for partitioning by it (#10).
Ids are server-generated UUIDs stored as `text`.

## Health

- `GET /health/live` answers 200 `{"status":"ok"}` whenever the process answers. It checks no
  dependency, so an outage of the database never makes an orchestrator restart every replica.
- `GET /health/ready` runs every probe at once, on every request: 200
  `{"status":"ok","checks":{"database":"up"}}` when all answer, 503
  `{"status":"unavailable","checks":{"database":"down"}}` when one does not. Today the only probe is
  `database` (`SELECT 1` through the pool); Redis joins it with the rate limits. A probe's error goes
  to the log, never into the response.
- Both replace `GET /health`, which no longer exists.
