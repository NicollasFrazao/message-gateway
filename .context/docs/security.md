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
| Malformed input reaching the application | zod at the boundaries: the environment in `src/config.ts`, strict request schemas in `src/http/` (an unknown property is a 422) |
| Internal details leaking in responses | a 500 is a problem body with no cause, only the request id; `GET /health/ready` answers only `up` / `down`; responses are parsed by their strict schema, so an unlisted field fails instead of leaking |
| A client using the API without a key | every route under `/v1/` except the OpenAPI document requires `Authorization: Bearer <key>` (see "API keys") |
| One account reading another's data | the account of a request is the one its key belongs to, never one named in the request |
| Log or header injection through `X-Request-Id` | only `^[A-Za-z0-9._-]{1,128}$` is reused and echoed; anything else is replaced by a new UUID |
| Forged status updates | status webhooks are signed, from the webhook phase on |
| Abuse by one account | a per-caller request limit in each API process today (600 a minute, a 429 past it; see api-conventions.md, "Request limit"); the per-account rate limits, from the rate-limit phase on |
| Vulnerable dependencies | `npm audit --omit=dev --audit-level=high` as a CI job and in `npm run gate`; Dependabot; CodeQL |
| Secrets in code | `sonarjs/no-hardcoded-secrets` and `no-hardcoded-passwords`; configuration from the environment |

The only credentials in the repository are the local docker compose ones (`gateway` / `gateway`),
used by the development and CI databases and as the `DATABASE_URL` default, and nowhere else. A real
deployment sets `DATABASE_URL`.

## Out of scope (documented, not forgotten)

- **No real providers.** Delivery is simulated ([ADR 0003](adr/0003-simulated-providers.md)), so no
  provider credentials exist to leak.
- **TLS** is the job of the proxy in front of the service.
- **Key management** beyond creation: revoking a key is an SQL update for now
  ([tech-debt.md](tech-debt.md), TD-10).

## API keys

- **Format**: `mgw_` followed by 32 random bytes (256 bits, `node:crypto` `randomBytes`) in base64url,
  47 characters. The marker makes a leaked key recognisable to people and to secret scanners.
- **Creation**: `npm run account:create -- --name <name>` creates the account and its first key and
  prints the key **once**. It is never stored, logged or shown again.
- **Storage**: `api_keys.key_hash` holds `sha256(key)` (32 bytes, unique) and `key_prefix` its first
  12 characters, to tell keys apart in a list. The key carries 256 bits of entropy, so an unsalted,
  fast hash is enough: there is nothing to guess or precompute, unlike a password, and a slow hash
  would only cost every request. Whoever reads the table cannot use what is in it.
- **Lookup**: a malformed key is refused before any query. A well-formed one is hashed and looked up
  among the keys with no `revoked_at`.
- **Answer**: a missing, malformed, unknown or revoked key all get the same 401 with
  `WWW-Authenticate: Bearer`, so the answer reveals nothing about which keys exist.
- **Cache and revocation lag**: `Authenticator` keeps each lookup, found or not, in memory for
  `API_KEY_CACHE_TTL_SECONDS` (default 30), keyed by the hash, never the key. A revoked key therefore
  keeps working for up to the TTL on every API replica that cached it, and a key that was looked up
  just before it was created is refused for as long. Set the TTL to `0` to look up every request. The
  cache holds at most 10 000 entries and drops the oldest past that, so a flood of random keys cannot
  grow memory without bound.
- **Isolation**: the authenticated account id is attached to the request by the hook and is the only
  account a route reads. `GET /v1/account` takes no account id from the request; an integration test
  checks that two keys see two different accounts and that a query parameter changes nothing.

## Reporting a vulnerability

See `SECURITY.md` at the repository root: report privately through GitHub's private vulnerability
reporting, not in a public issue.
