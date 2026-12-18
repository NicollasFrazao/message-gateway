# 0016. Webhooks as a resource, per-message routing and signatures shared with the dispatcher

- Status: accepted, amended by [0017](0017-messages-may-name-their-webhooks-routing-filtered-at-each-event.md)
- Date: 2026-12-10

## Context

The gateway promises to tell each client when its messages change status, in signed requests
([project overview](../project-overview.md)). Until #88 there was nowhere to say where those requests
go: no table, no route, no secret. #88 adds webhook registration, in four pieces: the table, the
domain model and the repository (#97), the destination guard against server-side request forgery
(#98), strong `ETag`s, `If-Match` and Merge Patch in the HTTP layer (#99), and the routes and use
cases (#96). The dispatcher that posts the events comes after it, in the webhook delivery phase.

Three questions had to be settled before the routes, because the dispatcher builds on the answers:
how a client manages its endpoints, which endpoints one message's events go to, and how a receiver
verifies them.

## Options

**Registration.**

1. **One callback URL per account**, a field of the account: nothing to list, but one receiver for
   every kind of event, no way to stage a new endpoint beside the old one, and no secret rotation
   without a gap.
2. **A callback URL per message**, sent with each submission: flexible, but every submission carries
   and the gateway stores a URL that must be checked against SSRF on each request, and there is no
   place for a secret the client did not send itself.
3. **Webhooks as a resource of the account**, `/v1/webhooks`, each with its URL, the event types it
   receives, whether it is enabled, and its own signing secret, managed with the same conventions as
   every other resource.

**Routing.**

1. **Routed at submission**: the webhooks a message's events go to are fixed when it is accepted and
   stored with it. A webhook added or disabled later does not affect messages already in flight.
2. **Routed per event, at dispatch**: each status event of a message goes to the account's webhooks
   that are enabled and subscribed to its event type **when the event is dispatched**.

**Signatures.**

1. **A scheme of their own** for webhooks.
2. **The scheme of the provider callbacks** ([ADR 0014](0014-provider-callbacks-signed-with-hmac-over-the-timestamp-and-raw-body.md)):
   HMAC-SHA256 over `${timestamp}.${rawBody}`, sent as two headers, `X-Callback-Timestamp` and
   `X-Callback-Signature: sha256=<hex>`, through the one `CallbackSignatures` port.
3. **The request format of [sqs-webhook-dispatcher](https://github.com/NicollasFrazao/sqs-webhook-dispatcher)**,
   another service of this portfolio: the same HMAC-SHA256 over `<t>.<raw body>`, in one header,
   `X-Webhook-Signature: t=<unix seconds>,v1=<hex>`, with one more `v1=` entry per extra valid
   secret, next to `X-Webhook-Id`, `X-Webhook-Event` and `X-Webhook-Attempt`.

## Decision

Registration option 3, routing option 2, signature option 3.

### Webhooks as a resource

- `POST /v1/webhooks` registers a webhook: `url`, `events` (a non-empty list of `message.<status>`,
  or `null` for every event type, those added later included) and `enabled` (`true` by default).
  The answer is a **201** with `Location: /v1/webhooks/{id}` that carries the signing secret, `whsec_` and 32 random bytes in base64url.
  It is shown **only** there and in the answer of a rotation: `GET` and the list never return it, as
  the API key is shown only by `account:create`.
- `GET /v1/webhooks` (paginated, oldest first) and `GET /v1/webhooks/{id}` read them without the
  secret.
- `PATCH /v1/webhooks/{id}` takes a **JSON Merge Patch** (`application/merge-patch+json`, RFC 7396)
  of `url`, `events` and `enabled`; `events: null` is "every event type", which is exactly what a
  Merge Patch `null` means for a member. `If-Match` is **required**: 428 without it, 412 when the
  webhook has another version. A patch that changes nothing writes nothing and keeps the version.
- `DELETE /v1/webhooks/{id}` soft-deletes the webhook and frees its slot. `If-Match` is **required**,
  as on a `PATCH`: 428 without it, 412 when the webhook has another version. A delete is as much a
  lost update as a patch: deleting a webhook the client has not seen changed (re-pointed at another
  `url`, re-enabled) discards a change someone else made, so it is fenced the same way (#101).
- `POST /v1/webhooks/{id}/secret-rotations` gives the webhook a new secret and answers it with a
  **201**, since it creates a rotation, as a create of a webhook does. The
  replaced secret keeps signing for **24 hours** (`SECRET_ROTATION_OVERLAP_MS`), so a receiver can
  deploy the new one without losing a delivery. Only one previous secret is kept. `If-Match` is
  honoured when sent (412 on another version), not required.
- Every webhook carries a `version`, raised by every write and fenced in the `UPDATE` itself. Its
  strong `ETag`, `"<version>"`, is on every answer that returns the webhook.
- An account has at most **10** live webhooks (`WEBHOOKS_PER_ACCOUNT_MAX`); the eleventh is a 422
  `webhook_limit_reached`. The count and the insert are serialised per account by an advisory
  transaction lock (#97).
- Another account's webhook is a **404** on every route, as an id that does not exist.
- Every URL passes the domain's rules (`https`, or `http://localhost` in development only; no user
  info, no fragment; at most 2048 characters), then the **destination guard** (#98): a host that is or
  resolves to a private or reserved address, or resolves to nothing, is a 422
  `webhook_url_not_allowed`, on a create and on a `PATCH` that changes `url`.

### Per-message routing, at dispatch

> Amended by [ADR 0017](0017-messages-may-name-their-webhooks-routing-filtered-at-each-event.md): a
> message may name up to 10 of its account's webhooks, and its events then go only to those, still
> filtered by `events` and liveness at each event.

When a message reaches a status, its event goes to every webhook of the message's account that is
**enabled** and whose `events` is `null` or holds `message.<status>`, as they stand when the event is
dispatched. The dispatcher asks the destination guard again before each delivery, since what a name
resolves to may change after registration.

> Amended by #125: the address is also checked when the sender connects, through the guard's
> blocklist (`HttpWebhookSender`'s custom `lookup`), so the check before delivery cannot be bypassed
> by a DNS change between the check and the connection.

Routing at submission would store a list per message, and a client fixing a broken endpoint would
still see its in-flight messages go to the old one. Routing per event keeps the message model as it
is, makes a disable or a delete take effect at once, and bounds the fan-out at 10 per event.

### Signatures shared with the dispatcher

A webhook delivery carries the headers of sqs-webhook-dispatcher (#6):

```
X-Webhook-Id: <event id>            the same on every attempt and every webhook, to deduplicate
X-Webhook-Event: <event type>       message.<status>
X-Webhook-Attempt: <n>              from 1
X-Webhook-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">[,v1=<hex>]
```

During the overlap of a rotation the header carries **one `v1` entry per valid secret**
(`Webhook.secretsAt(now)`, the current one first), so a receiver verifies with whichever it holds.
A receiver refuses a `t` too far from its clock. The gateway exports the dispatcher's verifier
contract, `verify(secret, rawBody, header, { toleranceSeconds, nowSeconds })`, so one receiver works
for both services.

**Why it differs from ADR 0014.** The HMAC is the same: SHA-256 over `<timestamp>.<raw body>`,
compared in constant time. Only the framing differs. The provider callbacks imitate what a provider
sends to the gateway, a timestamp header and a `sha256=` signature header, and the gateway is the
only party that verifies them. Webhooks are what the gateway sends to its clients, and a client that
already receives the dispatcher's events should not need a second verifier. The `t=,v1=` form also
carries several signatures in one header, which a rotation needs and `sha256=<hex>` cannot express.
So the webhooks sign through a port of their own, `WebhookSignatures`, built in the delivery phase
(#90), and `CallbackSignatures` stays as ADR 0014 left it.

## Consequences

- The webhook routes follow every convention of the API: snake_case, strict validation, problem
  details, the rate limits, the OpenAPI document checked against every answer in the integration
  tests. A `POST` under `/v1/`, a create or a rotation, is refused with 503 while the outbox lags, as
  every submission is.
- A client that loses its secret has no way to read it again; it rotates, which is the safer habit.
- The secret is stored as written, not hashed: the dispatcher needs it to sign. Reading the
  `webhooks` table is reading every client's signing secret; see [security.md](../security.md).
- Routing at dispatch means the set of receivers of a message's events may change while it is in
  flight. That is the intent; a client that needs a fixed set does not change its webhooks meanwhile.
- Two framings of one HMAC live side by side: `CallbackSignatures` for the provider callbacks
  (ADR 0014) and `WebhookSignatures` for the webhooks. Each can change without the other. The
  webhooks' can change only together with sqs-webhook-dispatcher, since receivers are shared.
- What is decided here for the dispatcher (routing at dispatch, the guard before each delivery, one
  signature per valid secret) is implemented with it, in the webhook delivery phase.
- A client reads its webhook's deliveries and their attempts as sub-resources of the webhook, and asks
  for a failed one to be attempted again with `POST /v1/webhooks/{id}/deliveries/{delivery_id}/attempts`
  (#140, dated 2026-12-18). The manual-attempt rule: it gives the delivery **one more post** and a
  **new 24-hour deadline counted from the request**, not from the event; it is allowed **only from
  `failed`** (any other status is a 409 `delivery_not_failed`); and it is **never** allowed for a
  **deleted webhook**, whose deliveries are a 404 as an unknown id is. A retryable failure of the
  manual post fails the delivery again rather than starting a new retry schedule, so a client cannot
  turn one request into a day of retries against a receiver that is down.

## How it is proven

| Claim | Test |
| --- | --- |
| Every status event reaches each webhook that receives it once, none duplicated and none missing, and every delivery ends `delivered`, `failed` or `cancelled`: a 2xx delivered, a 503 retried then delivered, a 400 failed as `http_400`, a deleted webhook's rows `cancelled` as `webhook_deleted`; every delivered body verifies with `verify` of `src/webhook-verify.ts`; a manual attempt delivers a failed one with its second attempt row | `test/integration/webhooks-end-to-end.test.ts`, from `POST /v1/messages` through the drain, the provider callbacks and the dispatcher to a local receiver (#141, dated 2026-12-18) |
| The deliveries are listed and read with their attempts through the API, and the manual attempt is allowed only from `failed` and never for a deleted webhook | `test/integration/http/webhook-deliveries.test.ts` |
| The repositories and the queue behave alike in PostgreSQL and in memory | the contract suite: `test/contract/webhook-repository.contract.ts`, `webhook-delivery-queue.contract.ts`, `webhook-delivery-repository.contract.ts` and `webhook-scope.ts` |
