---
type: agent
name: Code Reviewer
description: Review a diff against the layer rules, the outbox guarantee, the migrations and the quality gate
agentType: code-reviewer
phases: [R, V]
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Code reviewer

## Before approving

- The gate is green: `npm run gate` (lint, typecheck, architecture, unused, test:coverage, audit,
  context), and commitlint on every commit. The PR's Verification section states results
  ("71/71 tests, coverage 97/100/89/97"), not "tested".
- No new `eslint-disable` without a same-line reason; no new `TODO`.

## Where bugs hide in this code

1. **A provider called from a request.** Delivery goes through the outbox, written in the same
   transaction as the message ([ADR 0002](../docs/adr/0002-transactional-outbox-in-postgresql.md)).
2. **Two writes that must agree, in two transactions.** The message, its idempotency key and its
   outbox record commit together or not at all.
3. **Check-then-act.** Reading a row, deciding, then writing without a lock, a `SKIP LOCKED` claim
   or a constraint.
4. **A layer shortcut.** `src/http/` or `src/worker/` importing `src/infrastructure/` (the
   architecture check fails), or the application importing `pg` or `fastify`.
5. **`process.env` outside `src/config.ts`**, or a new variable without its zod rule, default and
   row in `architecture.md`.
6. **An edited migration.** Applied migrations are immutable; a change is a new file.
7. **An error detail in a response.** Errors go to the log; responses carry stable codes.

## Tests to ask for

A change to delivery: the success path, a transient failure retried, a permanent failure not
retried, and a crash between steps. A new guard in SQL: a raw-SQL test that tries to break it.
