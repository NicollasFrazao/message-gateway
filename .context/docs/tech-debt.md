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
| TD-01 | No client authentication | Not part of the foundation; the delivery guarantees come first | An API key per account, checked by a Fastify hook |
| TD-02 | Providers are simulated | Accepted in ADR 0003 | A real adapter behind the same provider port |
| TD-03 | The queue is a PostgreSQL table | Accepted in ADR 0002 | A broker fed by the outbox, if throughput ever needs it |
| TD-04 | Runs from source with `tsx`, no build or image | Out of scope for a portfolio service | `tsc` build to `dist/` and a container image |
| TD-05 | The worker only checks the database; it drains nothing yet | The outbox arrives in a later phase (umbrella issue #1) | The outbox phase wires the drain loop into `src/worker.ts` |
| TD-06 | The worker logs with `console`, not with the API's structured logger | One logger dependency (Fastify's) for now | A shared logger once the worker has real work |
| TD-07 | Dependabot ignores TypeScript majors | typescript-eslint does not support TypeScript 7 yet | Remove the `typescript` ignore rule in `.github/dependabot.yml` once typescript-eslint supports 7.x |
