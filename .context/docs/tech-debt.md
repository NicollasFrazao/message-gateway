---
type: doc
name: tech-debt
description: Known gaps, with the reason each is still open
category: debt
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Technical debt

Known gaps, each a decision with a reason. When one is picked up, it becomes an issue and its number
goes here.

| Id | Gap | Why it is open | What closes it |
| --- | --- | --- | --- |
| ~~TD-01~~ | ~~No client authentication~~ | Closed by #29: an API key per account, checked by an `onRequest` hook on `/v1/` | — |
| TD-02 | Providers are simulated | Accepted in ADR 0003 | A real adapter behind the same provider port |
| TD-03 | The queue is a PostgreSQL table | Accepted in ADR 0002 | A broker fed by the outbox, if throughput ever needs it |
| TD-04 | Runs from source with `tsx`, no build or image | Out of scope for a portfolio service | `tsc` build to `dist/` and a container image |
| TD-05 | The worker only checks the database; it drains nothing yet | Since #38, every queued submission writes an `outbox` row, so rows accumulate (nothing is sent) until the drain lands in a later phase (umbrella issue #1) | The outbox phase wires the drain loop into `src/worker.ts`, claiming due rows by `available_at` with `FOR UPDATE SKIP LOCKED` |
| TD-06 | The worker logs with `console`, not with the API's structured logger | One logger dependency (Fastify's) for now | A shared logger once the worker has real work |
| TD-07 | Dependabot ignores TypeScript majors | typescript-eslint does not support TypeScript 7 yet | Remove the `typescript` ignore rule in `.github/dependabot.yml` once typescript-eslint supports 7.x |
| TD-08 | `lint:openapi` runs in `npm run gate` but is not a CI job yet | The change that added it (#29) was made by the delivery agent, which may not edit `.github/workflows/` | A maintainer adds an `openapi` job running `npm run lint:openapi` to `ci.yml` and makes it a required check |
| TD-09 | `account:create` writes the account and its first key in two statements, not one transaction | The first transaction port, `SubmissionUnitOfWork` (#38), is scoped to submissions on purpose (architecture.md, "Transactions"); a failure between the two writes leaves an account without a key, which is harmless and visible | An account unit of work port with the same pattern, used by `createAccount` |
| TD-10 | API keys can be revoked only in SQL (`UPDATE api_keys SET revoked_at = now() WHERE id = ...`) | No key-management route is in the plan yet | A key-management route or script |
| TD-11 | The request limit is one ceiling for every caller, counted in the memory of each API process | The per-account limits (`rate_limit_per_sec`, `burst`) and the shared store they need belong to the rate-limit phase (umbrella issue #1); the ceiling, added with #38, only stops a runaway client | The rate-limit phase enforces each account's own limit across processes and replaces `src/http/request-limit.ts` |
