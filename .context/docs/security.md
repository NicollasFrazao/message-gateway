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
| Abuse by one account | a per-account token bucket on every authenticated route, a batch costing one token per message: 429 with `Retry-After` past it (see "Rate limits") |
| Guessing API keys, or flooding the key lookup | a per-IP token bucket checked **before** the key is looked up, so a client sending invalid keys is refused with a 429 after `IP_RATE_LIMIT_BURST` lookups at most (CodeQL alert 3 on #34) |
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

## Rate limits

- **Per IP, before the key lookup.** The per-IP hook is added before the authentication hook, and
  Fastify runs `onRequest` hooks in that order, so a request over its address's limit never reaches
  the key store or the cache. The address is the socket's: `X-Forwarded-For` is read only when
  `TRUST_PROXY` is set, because a client could otherwise pick a new address for each request. Set it
  only behind a proxy that overwrites the header.
- **Per account**, with the account's own policy, read with the key in one query and cached with it.
- **Failing open is a trade-off.** When Redis does not answer, the default lets the request through
  with a `warn` log line and a `rate_limiter_unavailable` count: a Redis outage then leaves every
  account and address unlimited until it ends, which is the price of not turning that outage into a
  full API outage ([ADR 0006](adr/0006-distributed-rate-limits-in-redis-failing-open.md)). The
  submission's correctness does not depend on the limit: the outbox and the idempotency keys live in
  PostgreSQL. A deployment that prefers refusing to being unlimited sets
  `RATE_LIMIT_FAIL_CLOSED=true` and gets a 503 with `Retry-After` instead.

## Reporting a vulnerability

See `SECURITY.md` at the repository root: report privately through GitHub's private vulnerability
reporting, not in a public issue.
