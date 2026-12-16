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
| A client using the API without a key | every route under `/v1/` except the OpenAPI document and the provider callbacks (signed instead) requires `Authorization: Bearer <key>` (see "API keys") |
| One account reading another's data | the account of a request is the one its key belongs to, never one named in the request |
| Log or header injection through `X-Request-Id` | only `^[A-Za-z0-9._-]{1,128}$` is reused and echoed; anything else is replaced by a new UUID |
| Forged status updates from a provider | every provider callback is signed with HMAC-SHA256 under the provider's own secret, over its timestamp and raw body, and refused with 401 otherwise (see "Provider callbacks") |
| A captured provider callback sent again | the timestamp is signed and refused outside `CALLBACK_TIMESTAMP_TOLERANCE_SECONDS` of now, either way; a replay inside the window is an idempotent no-op |
| Forged status updates to clients | each webhook has its own signing secret, `whsec_` and 32 random bytes, answered only by its create and its rotations; deliveries are signed with it, HMAC-SHA256 over the timestamp and the raw body, one signature per valid secret during the 24-hour overlap of a rotation (see "Webhook signatures", [ADR 0016](adr/0016-webhooks-as-a-resource-per-message-routing-and-signatures-shared-with-the-dispatcher.md)) |
| One client overwriting another's change to a webhook | every write is fenced by the webhook's `version`: `PATCH` requires `If-Match` with its strong `ETag` (428 without, 412 on another version) |
| A webhook URL aimed at the gateway's own network (server-side request forgery) | `DnsWebhookDestinationGuard` resolves the URL's host with `dns.lookup` and blocks it when any of its addresses is private, loopback, link-local, CGNAT, multicast or otherwise reserved, in IPv4, IPv6 or IPv4-mapped form, against one `net.BlockList`; only `localhost` may resolve to loopback, and only where it is allowed. `POST /v1/webhooks` and a `PATCH` of `url` call it before storing (422 `webhook_url_not_allowed`). The worker's dispatcher does not ask the guard again: it posts every delivery, retries included, through `HttpWebhookSender`, whose check at connect time is the stronger form of the same test. The ranges live in `src/infrastructure/blocked-addresses.ts`, shared with `HttpWebhookSender`, which checks them again **at connect time**: its custom `lookup` refuses the connection (`EWEBHOOKBLOCKED`, a `blocked_address` result) when any address the host resolves to is blocked, so the address connected to is the one checked and a DNS change after the guard's answer (DNS rebinding) cannot point a delivery inside the network; an address literal, which Node connects to without a lookup, is checked before the request opens. The sender follows no redirect, gives each request a connection of its own, and reads at most 64 KiB of a response body. A `blocked_address` fails the delivery at once, with no retry ([ADR 0019](adr/0019-webhook-delivery-retries-classified-by-response-under-a-24-hour-deadline.md)), so a host that now resolves inside the network is never tried again; in the running worker `localhost` may resolve to loopback only when `NODE_ENV` is `development`, as for the guard |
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

## Provider callbacks

`POST /v1/providers/{provider}/callbacks` is where a provider reports what became of a message it
accepted ([ADR 0014](adr/0014-provider-callbacks-signed-with-hmac-over-the-timestamp-and-raw-body.md)).
A provider has no API key, so the route is public and the signature authenticates it.

- **Signature**: `X-Callback-Signature: sha256=<hex>`, the HMAC-SHA256 of
  `<X-Callback-Timestamp>.<raw body>` under the provider's secret. It covers the body exactly as
  received, kept by the JSON parser before parsing, and is compared with `timingSafeEqual`, so the
  time a comparison takes says nothing about how much of a guess was right.
- **Checked first**: in the route's `preValidation` hook, before the body is validated or anything is
  read from the database. A wrong secret, a tampered body, a missing header or a stale timestamp is
  the same 401 `invalid_signature`, without `WWW-Authenticate`, as it is not about an API key. An
  unknown provider is a 404; provider names are configuration, not secrets.
- **Replay window**: the timestamp is refused when further than
  `CALLBACK_TIMESTAMP_TOLERANCE_SECONDS` (default 300) from now, in the past or the future. A replay
  inside the window is harmless: a message moves `sent → delivered` or `sent → failed` once, and the
  same callback again finds a message that is no longer `sent` and changes nothing (204).
- **Secrets per provider**: `PROVIDER_<NAME>_CALLBACK_SECRET`, at least 32 characters, read once at
  startup. A short secret stops the process with an error that names the variable, never the value.
  A provider without a secret has every callback refused, so leaving one unset is safe. One
  provider's secret cannot sign for another, as the provider in the path selects the secret.
- **Limits**: the route is outside the API key, the rate limits and the backpressure. A refused
  callback costs one HMAC and no query; an accepted one, one short transaction on an indexed lookup.

## Webhook signatures

What the gateway sends to a client's webhook is signed so the client can tell it from a forgery
([ADR 0016](adr/0016-webhooks-as-a-resource-per-message-routing-and-signatures-shared-with-the-dispatcher.md)),
in the format of sqs-webhook-dispatcher, so one receiver verifies both services.

- **Signing**: `X-Webhook-Signature: t=<unix seconds>,v1=<hex>`, each `v1` the HMAC-SHA256 of
  `<t>.<raw body>` under one of the webhook's secrets, through the `WebhookSignatures` port
  (`hmacWebhookSignatures`). Signing with no secret is a `RangeError`, never a header without a
  signature.
- **Rotation overlap**: for 24 hours after a rotation the header carries two `v1` entries, the new
  secret's first and the replaced one's after it (`Webhook.secretsAt`), so a receiver still holding
  the old secret keeps verifying while it deploys the new one. After the overlap, only the new secret
  signs, and the old one verifies nothing.
- **Replay**: the timestamp is signed with the body, and the verifier refuses one further than
  `toleranceSeconds` (default 300) from its clock, in the past or the future. A replay inside the
  window carries the same `X-Webhook-Id`, which a receiver deduplicates on.
- **The verifier**: `src/webhook-verify.ts`, which imports only `node:crypto`, compares each `v1`
  with `timingSafeEqual`, refuses any malformed header (empty, no or two `t`, a non-numeric `t`, no
  `v1`, a `v1` that is not 64 hex digits, an entry without `=`) and never throws. It must be given
  the body exactly as received, before any JSON parsing.

## Reporting a vulnerability

See `SECURITY.md` at the repository root: report privately through GitHub's private vulnerability
reporting, not in a public issue.
