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
| `unit` | `test/unit/**/*.test.ts` | nothing | configuration parsing, the HTTP app with a fake database probe, and every domain rule (`test/unit/domain/`) |
| `tooling` | `eslint-rules/*.test.mjs`, `scripts/*.test.mjs` | nothing | the local ESLint rules (RuleTester) and the context-surface script |
| `integration` | `test/integration/**/*.test.ts` | PostgreSQL | the migration runner and `GET /health` against a real database |

`npm test` runs all three; `npm run test:coverage` adds the V8 coverage gate: **80% on lines,
branches, functions and statements** over `src/`. The entry points `src/api.ts`, `src/worker.ts`
and `src/migrate.ts` are excluded: they only wire tested parts together and start the process.

## Integration tests

- `test/integration/global-setup.ts` **drops and recreates** `<database>_test` next to the database
  in `DATABASE_URL`, and migrates it from `migrations/`. Every run starts from an empty schema, a
  broken migration fails the run at setup, and development data is never touched. CI uses a
  `services: postgres` container.
- Files run **one after another** (`fileParallelism: false`): they share one database.
- `testPool()` opens a pool on the test database; `withScratchDatabase(admin, work)` gives a test a
  brand-new empty database and drops it afterwards, for tests that need a schema of their own (the
  migration runner's).
- The migration runner takes its folder as a parameter, so tests feed it temporary folders with
  ordered, failing or misnamed files instead of touching `migrations/`.

## What each integration file covers

| File | Scenarios |
| --- | --- |
| `migrate.test.ts` | `001_init.sql` on an empty database; nothing applied twice; three concurrent runs; name order and incremental runs; a failing file rolled back whole; a misnamed file refused |
| `health.test.ts` | 200 with the test database; 503 with a database that does not exist |

## Writing a new test

Arrange, act, assert, separated by blank lines. Assert on responses and on database state, not on
internals. Inject fakes through the parameters the code already takes (`probeDatabase`, the
migrations folder) rather than mocking `pg`. Literal values are fine in tests (`no-magic-numbers` is
off there).
