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

Requirements: Node.js 22 and Docker.

```bash
npm ci                         # also installs the git hooks (husky, via "prepare")
docker compose up -d --wait    # PostgreSQL 16 on localhost:5432 (user/password/db: gateway)
npm run migrate                # applies migrations/ to the development database
npm run start:api              # http://localhost:3000/health
npm run start:worker           # the worker process, in another terminal
```

Configuration comes from the environment, read once by `loadConfig` (`src/config.ts`):
`DATABASE_URL`, `PORT`, `LOG_LEVEL`. An invalid value fails at startup, naming the variable.

## Day to day

| Task | Command |
| --- | --- |
| The whole gate, in the CI order | `npm run gate` |
| Unit tests only, no database | `npm run test:unit` |
| Integration tests (database up) | `npm run test:integration` |
| Local ESLint rules and scripts | `npm run test:tooling` |
| Everything, with the coverage gate | `npm run test:coverage` |
| One file | `npx vitest run test/unit/config.test.ts` |
| Fix what ESLint can fix | `npx eslint . --fix` |
| Layer rules | `npm run check:architecture` |
| Unused files, exports, dependencies | `npm run check:unused` |
| Regenerate the agent surfaces | `npm run export:context` |

Before committing, the full gate in [development-conventions.md](development-conventions.md#quality-gate).

## Recipe: a schema change

1. A new file `migrations/NNN_description.sql`, the next free number; never edit an applied one.
2. Put the guards in the schema (`NOT NULL`, `CHECK`, `UNIQUE`, foreign keys) and test each one in
   `test/integration/` with raw SQL that tries to break it.
3. The integration suite recreates its database each run, so `npm run test:integration` applies it;
   `npm run migrate` applies it to the development database.

## Recipe: a new route

1. Domain rules first, with unit tests in `test/unit/`.
2. A use case in `src/application/`, with the ports it needs.
3. The adapter in `src/infrastructure/`, wired in `src/api.ts` (or `src/worker.ts`).
4. The route in `src/http/` with a zod schema; it receives the use case, never the pool.
5. Integration tests through `app.inject`, then the endpoint in the README.

## Recipe: a pull request

Branch from `master` with a prefix (`feat/`, `fix/`...), commit in Conventional Commits, run
`npm run gate`, open the PR with the template filled in with results, and `Closes #N` in English.
