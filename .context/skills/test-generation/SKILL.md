---
type: skill
name: Test Generation
description: Add unit and integration tests for a capability or a bug fix in this repository. Use when a change needs tests or coverage dropped
skillSlug: test-generation
phases: [E, V]
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Test generation

Follow [agents/test-writer.md](../../agents/test-writer.md). The procedure:

1. **Domain rule or configuration?** A unit test in `test/unit/` for the allowed case and each
   refusal (assert the error and that nothing changed).
2. **Route?** A unit test with `buildApp` and fake dependencies for each status code, then an
   integration test through `app.inject` with the real pool.
3. **Database behaviour?** An integration test in `test/integration/`; use `withScratchDatabase`
   when the test needs a schema of its own, and assert on rows, not on logs.
4. **Bug fix?** Write the failing test first, from the report, then fix.
5. **Database guard?** A raw-SQL test that expects the statement to be rejected.
6. Run `npm run test:coverage`; the gate is 80% on lines, branches, functions and statements.
