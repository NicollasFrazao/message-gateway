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
| `config-only-in-composition-roots` | The environment is read in one place, once, at startup. |
| `no-circular` | A cycle makes module load order matter. Type-only imports count too. |
| `no-orphans`, `not-to-unresolvable`, `no-dev-dependencies-in-src`, `src-does-not-import-tests` | Dead modules, broken imports, production code that needs a devDependency, and tests leaking into the build. |

## What exists today

| Layer | Holds |
| --- | --- |
| `src/domain/` | The rules of delivery, as pure code (below) |
| `src/application/`, `src/worker/` | Nothing yet: the use cases and the outbox drain land in later phases |
| `src/infrastructure/` | The `pg` pool, the database probe and the migration runner |
| `src/http/` | The Fastify app with `GET /health` |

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
| `errors.ts` | `DomainError` and its typed subclasses |

## Composition roots

- `src/api.ts` reads the configuration, opens the pool, builds the HTTP app with
  `buildApp({ probeDatabase, logger })` and listens on `PORT`. The HTTP layer never imports the pool:
  it receives a `probeDatabase` function.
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

An empty variable counts as unset.

## Database

- Schema changes are files `migrations/NNN_description.sql`, applied by `npm run migrate`
  (`src/infrastructure/migrate.ts`) in name order, **each in its own transaction**, under a
  PostgreSQL **advisory lock** so two processes starting together never apply a file twice.
- Each applied file is recorded in `schema_migrations` in the same transaction as the file. The table
  is created by `001_init.sql` itself; before it exists, the runner treats every file as pending.
- A `.sql` file with another name shape is refused before anything runs. An applied migration is
  never edited; a change is a new file.
- The pool fails a checkout after 5 seconds, so `GET /health` answers 503 promptly when the database
  is unreachable instead of hanging.

## Health

`GET /health` runs `SELECT 1` through the pool on every request: 200 `{"status":"ok","database":"up"}`
when it answers, 503 `{"status":"unavailable","database":"down"}` when it does not. The database
error goes to the log, never into the response.
