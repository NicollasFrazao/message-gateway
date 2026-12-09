# 0014. Provider callbacks signed with HMAC over the timestamp and raw body

- Status: accepted
- Date: 2026-12-09

## Context

A provider accepts a message (`sent`) long before it knows whether the recipient got it. It reports
that later, in a status callback that names the message by its own id: delivery stores it on
`messages.provider_message_id` with the `sent` transition (#77). The callback arrives at
`POST /v1/providers/{provider}/callbacks` and moves a `sent` message to `delivered` or `failed`.

A provider holds no API key of the gateway, so the route cannot sit behind the Bearer hook. Anyone who
can reach it could then forge a status: mark a message `delivered` that never was, or `failed` to
hide it. The callback needs an authentication of its own, which must also stop a callback captured
in transit from being sent again later.

## Options

1. **HMAC-SHA256 under a secret per provider, over `<timestamp>.<raw body>`**, sent as
   `X-Callback-Signature: sha256=<hex>` with `X-Callback-Timestamp` (Unix seconds), compared in
   constant time; a timestamp further than a tolerance from now is refused.
2. **HMAC over the body alone**, with no timestamp.
3. **An API key per provider**, as clients have, behind the existing Bearer hook.
4. **Mutual TLS**, or an allowlist of provider addresses.

## Decision

Option 1, behind the `CallbackSignatures` port (`sign`, `verify`), implemented with `node:crypto`
(`createHmac`, `timingSafeEqual`) in `src/infrastructure/hmac-callback-signatures.ts`, so the sender
of the simulated callbacks reuses it.

```
X-Callback-Timestamp: 1796637600
X-Callback-Signature: sha256=hex(HMAC-SHA256(PROVIDER_<NAME>_CALLBACK_SECRET, "1796637600." + raw body))
```

- The signature covers the **raw body**, the bytes as received, not the parsed JSON written back:
  two serialisations of one object differ, and the receiver must hash exactly what the sender did.
  The JSON body parser keeps each request's raw string in a `WeakMap` (`rawBodyOf`).
- The **timestamp** is inside the signature, so it cannot be changed without the secret, and is
  refused when further than `CALLBACK_TIMESTAMP_TOLERANCE_SECONDS` (default 300) from now **in
  either direction**: a callback replayed late is stale, and one dated ahead to outlive the window is
  refused too.
- The signature is checked in the route's `preValidation` hook, before the body is validated, so a
  forged request is a 401 `invalid_signature` and never learns the schema from a 422. An unknown
  provider is a 404.
- The secret is **per provider** (`PROVIDER_<NAME>_CALLBACK_SECRET`, at least 32 characters). A
  provider without one has every callback refused: no callback is ever accepted unsigned.

Option 2 accepts a captured callback forever. Option 3 makes a provider a client, with keys to
create, store and revoke, for a single route, and a key sent in a header is replayable just the
same. Option 4 is the job of the network in front of the service, and the simulated providers have
no certificates or addresses of their own (ADR 0003).

## Consequences

- **A replay inside the window is harmless.** The tolerance does not stop a callback being sent again
  within it; the state machine does. `sent → delivered` and `sent → failed` happen once: the same
  callback again, or a callback for a message that moved on, finds a message that is not `sent`,
  changes nothing and answers 204, so a provider that resends gets the answer it expects. A
  `delivered` message stays delivered whatever a later callback says.
- **Clocks must agree** to within the tolerance; a provider whose clock drifts past it has every
  callback refused until it is fixed.
- The route is public: outside the API key, the per-IP and per-account rate limits and the
  backpressure. The signature check is one HMAC before any read, and a refused callback touches no
  table.
- The lookup has no partition key: `(last_provider, provider_message_id)` is served by the partial
  index `messages_provider_message` (migration `012`), probed in every monthly partition, newest
  match first. A callback for a message whose month was dropped finds nothing and is a 204 no-op.
- Rotating a secret means a window where the provider signs with the old one and the API holds the
  new one; one secret per provider is all there is for now.
