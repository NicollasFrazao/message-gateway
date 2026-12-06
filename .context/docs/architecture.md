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

Today `src/domain/`, `src/application/` and `src/worker/` are empty: the foundation phase brings only
the configuration, the database plumbing and `GET /health`. The rules below already hold for them.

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
