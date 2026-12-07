---
type: agent
name: Test Writer
description: Unit and integration tests for the gateway, with faults injected through the code's own parameters
agentType: test-writer
phases: [E, V]
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Test writer

Read [testing-strategy.md](../docs/testing-strategy.md) first; it explains the three Vitest
projects and the integration database.

## Unit tests (`test/unit/`)

No database, no network. Configuration: call `loadConfig` with a literal environment object, never
`process.env`. HTTP: `testApp({ probes?, authenticate? })` from `test/support/http.ts`, then
`app.inject`; it closes every app after the test. Use cases: the in-memory repositories and the fakes
in `test/support/`. HTTP integration tests go through `ConformantClient`, never `app.inject` directly.

## Integration tests (`test/integration/`)

- `const pool = testPool();` per file, `pool.end()` in `afterAll`.
- A test that needs its own schema uses `withScratchDatabase(pool, async (scratch) => ...)`; it gets
  an empty database and drops it afterwards.
- The migration runner takes a folder: write temporary `.sql` files to a `mkdtemp` folder instead of
  touching `migrations/`.
- Concurrency: fire with `Promise.all` and assert on the database afterwards (rows recorded, nothing
  applied twice).
- Failures: assert the error and that nothing partial was committed.

## Done means

The test fails when the behaviour it covers is removed (try it), the gate is green, and coverage
stays at or above 80% on all four metrics.
