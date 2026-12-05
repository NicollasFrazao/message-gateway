---
type: skill
name: Code Review
description: Review a change in this repository against its layer rules, outbox guarantee and gate. Use when reviewing a pull request or a local diff before merge
skillSlug: code-review
phases: [R, V]
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Code review

1. Run `npm run gate` on the branch (database up). Record the numbers: tests passed, coverage on the
   four metrics.
2. Read the diff by layer, domain first. For each change, check the list in
   [agents/code-reviewer.md](../../agents/code-reviewer.md): provider calls outside the outbox,
   writes split across transactions, check-then-act, layer imports, `process.env`, migrations,
   error details in responses.
3. Check the docs moved with the code: TSDoc on new exports (lint enforces presence, not accuracy),
   the README for endpoints, `.context/docs/` when a rule or a decision changed, a new ADR when a
   decision is expensive to reverse.
4. Ask for the missing test rather than describing the bug: the reviewer's best evidence is a test
   that fails on the current code.
5. Leave one comment per finding, with the file and line, what goes wrong, and the smallest fix.
