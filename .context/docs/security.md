---
type: doc
name: security
description: Threat model, what is out of scope, and how to report a vulnerability
category: security
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Security

## Threat model, in scope

| Threat | Mitigation |
| --- | --- |
| A retried request sends a message twice | idempotent submission, from the submission phase on |
| SQL injection | every query is parameterized (`$1`); `sonarjs/sql-queries` flags SQL built from strings |
| Malformed input reaching the application | zod at the boundaries: the environment in `src/config.ts`, request bodies in `src/http/` |
| Internal details leaking in responses | `GET /health` answers only `up` / `down`; the database error goes to the server log |
| Forged status updates | status webhooks are signed, from the webhook phase on |
| Abuse by one account | per-account rate limits, from the rate-limit phase on |
| Vulnerable dependencies | `npm audit --omit=dev --audit-level=high` as a CI job and in `npm run gate`; Dependabot; CodeQL |
| Secrets in code | `sonarjs/no-hardcoded-secrets` and `no-hardcoded-passwords`; configuration from the environment |

The only credentials in the repository are the local docker compose ones (`gateway` / `gateway`),
used by the development and CI databases and as the `DATABASE_URL` default, and nowhere else. A real
deployment sets `DATABASE_URL`.

## Out of scope (documented, not forgotten)

- **No real providers.** Delivery is simulated ([ADR 0003](adr/0003-simulated-providers.md)), so no
  provider credentials exist to leak.
- **TLS** is the job of the proxy in front of the service.
- **Authentication** of clients is not part of the foundation; it is tracked in
  [tech-debt.md](tech-debt.md) until a phase takes it.

## Reporting a vulnerability

See `SECURITY.md` at the repository root: report privately through GitHub's private vulnerability
reporting, not in a public issue.
