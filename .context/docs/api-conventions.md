---
type: doc
name: api-conventions
description: The HTTP contract every route follows — versioning, authentication, wire format, validation, errors, request ids and the OpenAPI document
category: architecture
generated: 2026-12-06
status: filled
scaffoldVersion: "2.0.0"
---

# API conventions

What every route of the API promises its clients. The conventions are built once, in `src/http/`,
and every route inherits them by registering through the route registry (`RouteRegistry.add` in
`src/http/openapi.ts`); a route never sets them up itself.

## Versioning and paths

- Every client route lives under `/v1/`. A change that breaks a client is a new version prefix, or at
  least a `feat!:` commit with a `BREAKING CHANGE:` footer.
- Operational routes stay outside the version: `GET /health/live` and `GET /health/ready`.
- The OpenAPI 3.1 document of every route is served at `GET /v1/openapi.json`, without an API key.

| Method | Path | Auth | Answers |
| --- | --- | --- | --- |
| `GET` | `/health/live` | none | `200 {"status":"ok"}` while the process answers |
| `GET` | `/health/ready` | none | `200` when every probe answers, `503` otherwise, with `checks` per dependency |
| `GET` | `/v1/openapi.json` | none | the OpenAPI 3.1 document |
| `GET` | `/v1/account` | Bearer | the account of the key: `id`, `name`, `rate_limit_per_second`, `burst` |
| `POST` | `/v1/opt-outs` | Bearer | `201` with the new opt-out, or `200` with the one the account already had |
| `GET` | `/v1/opt-outs` | Bearer | a page of the account's opt-outs, oldest first (see [Pagination](#pagination)) |
| `GET` | `/v1/opt-outs/{id}` | Bearer | one opt-out of the account; `404` for an unknown id or another account's |
| `DELETE` | `/v1/opt-outs/{id}` | Bearer | `204`; `404` for an unknown id or another account's |
| `POST` | `/v1/messages` | Bearer | `201` with the message (`queued`, or `rejected` for an opted-out recipient) and `Location`; needs `Idempotency-Key` (see [Messages](#messages)) |
| `GET` | `/v1/messages` | Bearer | a page of the account's messages, **newest first**, without their events; filters `status`, `channel`, `batch_id`, `created_from`, `created_to` (see [Messages](#messages)) |
| `GET` | `/v1/messages/{id}` | Bearer | one message of the account with its events; `404` for an unknown id or another account's |
| `GET` | `/v1/messages/{id}/events` | Bearer | a page of the message's events, oldest first; `404` for an unknown id or another account's |
| `POST` | `/v1/message-batches` | Bearer | `201` with the outcome of each of 1 to 1000 messages and `Location`, never `207`; needs `Idempotency-Key` (see [Message batches](#message-batches)) |
| `GET` | `/v1/message-batches/{id}` | Bearer | one batch of the account, with the outcome of each item; `404` for an unknown id or another account's |
| `POST` | `/v1/webhooks` | Bearer | `201` with the new webhook, `Location`, its strong `ETag` and its signing `secret`, shown only here; `422` past 10 webhooks or for a URL the guard refuses (see [Webhooks](#webhooks)) |
| `GET` | `/v1/webhooks` | Bearer | a page of the account's webhooks, oldest first, without their secrets |
| `GET` | `/v1/webhooks/{id}` | Bearer | one webhook of the account, without its secret, with its strong `ETag`; `404` for an unknown id or another account's |
| `PATCH` | `/v1/webhooks/{id}` | Bearer | a JSON Merge Patch of `url`, `events`, `enabled`; needs `If-Match`: `200`, `412` for another version, `428` without it |
| `DELETE` | `/v1/webhooks/{id}` | Bearer | `204`; needs `If-Match`: `412` for another version, `428` without it; `404` for an unknown id or another account's |
| `POST` | `/v1/webhooks/{id}/secret-rotations` | Bearer | `201` with the webhook and its new `secret`; the replaced one signs for 24 more hours |
| `GET` | `/v1/webhooks/{id}/deliveries` | Bearer | a page of the webhook's deliveries, **newest first**, without their attempts; filters `status`, `event` (see [Webhook deliveries](#webhook-deliveries)) |
| `GET` | `/v1/webhooks/{id}/deliveries/{delivery_id}` | Bearer | one delivery with its `attempt_history`, oldest first; `404` through another webhook or account, or once the webhook is deleted |
| `POST` | `/v1/webhooks/{id}/deliveries/{delivery_id}/attempts` | Bearer | `202` with `Location` and the delivery, `pending` again for one more attempt; `409` `delivery_not_failed` unless it is `failed` |
| `POST` | `/v1/providers/{provider}/callbacks` | signature | `204`; a provider reports a sent message `delivered` or `failed` (see [Provider callbacks](#provider-callbacks)) |

## Authentication

- `Authorization: Bearer <api key>` on every route under `/v1/` except the document and the
  provider callbacks, which are signed instead ([Provider callbacks](#provider-callbacks)). The
  scheme is read in any case.
- A missing, malformed, unknown or revoked key is the same answer: **401**, `WWW-Authenticate: Bearer`
  and a problem body with `code: "unauthenticated"`. The answer never tells which case it was.
- The account a request acts for is always the key's, never one named in the request, so no request
  reads or writes another account.
- Keys, their storage and the cache in front of the lookup are described in [security.md](security.md).

## Rate limits

Every authenticated route (under `/v1/`, except the document) is limited twice, with token buckets
shared by every replica ([ADR 0006](adr/0006-distributed-rate-limits-in-redis-failing-open.md)):

- **Per client IP, before the key is looked up**: `IP_RATE_LIMIT_PER_SECOND` (default 20) and
  `IP_RATE_LIMIT_BURST` (default 40), 1 token a request. Over it: **429** `rate_limited` with
  `Retry-After`, and no `RateLimit` headers.
- **Per account**: the account's `rate_limit_per_second` and `burst`. A request costs 1 token; a
  batch costs one per message (1 to 1000; a body whose `messages` is not an array costs 1), so a batch
  larger than the account's burst is never accepted. Over it: **429** `rate_limited` with
  `Retry-After`, the seconds until a request of the same cost could pass.
- Every response to an authenticated request, 2xx and 4xx alike, tells the account where it stands
  ([draft-ietf-httpapi-ratelimit-headers](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/)):

  ```http
  RateLimit-Policy: "default";q=20;w=1
  RateLimit: "default";r=17;t=1
  ```

  `q` is the burst, `w` the window of the rate in seconds, `r` the requests left now and `t` the
  seconds until the bucket is full again. A 401, a 406 and the public routes (`/health/*`,
  `/v1/openapi.json`) carry neither.
- **When the limiter is unavailable** (Redis down): by default the request passes, without the
  `RateLimit` headers. With `RATE_LIMIT_FAIL_CLOSED=true` it is a **503**
  `rate_limiter_unavailable` with `Retry-After: 1`.

## Backpressure

A `POST` under `/v1/` (`/v1/messages`, `/v1/message-batches`, `/v1/opt-outs`, `/v1/webhooks` and its
secret rotations) is refused while
delivery lags behind: when the oldest due work in the outbox is older than `MAX_QUEUE_LAG_SECONDS`
(default 60), it is a **503** `queue_lagging` with `Retry-After: 10`, so clients slow down rather than
grow the queue. It runs after authentication and the account limit, so the response still carries
`RateLimit` and `RateLimit-Policy`, and the request has used its token. `GET` routes are never
refused. The lag is read at most about once a second; when it cannot be read, the request passes.

## Wire format

- Request and response bodies are JSON (`application/json`); errors are
  `application/problem+json`.
- **Property names are snake_case on the wire** (`rate_limit_per_second`) and camelCase in the code
  (`rateLimitPerSecond`). The mapping happens in exactly two places: the validator compiler for
  input (body, query and path parameters) and the serializer compiler for output (`src/http/validation.ts`, using `src/http/case.ts`). Handlers and schemas never
  see snake_case.
- The renaming is deep: it walks nested objects and arrays, **except inside a free-form map**: a
  map whose keys are the client's data (a message's `metadata`, push `content.data`). Its schema is
  wrapped in `freeFormMap(...)` (`src/http/free-form.ts`); the validator and the serializer find the
  marked maps in the route's schema and leave their keys exactly as written, both ways, and a
  validation pointer into one keeps the key's spelling (`/metadata/orderId`). A new free-form map
  must be marked the same way.
- A request property that is not snake_case (`rateLimit`) is refused as unknown instead of being
  read as the property it would rename to.

## Content negotiation

| Case | Answer |
| --- | --- |
| A body with a `Content-Type` other than `application/json` (parameters such as `charset` allowed) | **415** `unsupported_media_type` |
| A body with a media type the route does not list in `bodyMediaTypes` (`application/json` when left out), such as JSON to a route that takes `application/merge-patch+json` only | **415** `unsupported_media_type` |
| A JSON or Merge Patch body that does not parse | **400** `malformed_request` |
| An `Accept` header with none of `application/json`, `application/problem+json`, `application/*`, `*/*` | **406** `not_acceptable` |
| No `Accept` header | accepted |

`application/merge-patch+json` (RFC 7396) shares the JSON parser: the same limit, the same 400, and
the raw body kept for `rawBodyOf`.

## Validation

- Schemas are zod, written in camelCase, and **strict**: an object rejects properties it does not
  list. Fastify's own (Ajv) compilers are replaced, so nothing is validated twice.
- Every problem with a request is a **422** `validation_failed`, with one entry per problem in
  `errors[]`, each with the **JSON Pointer** (RFC 6901) of the place in the request, written as the
  client sent it: `/foo` for an unknown property `foo`, `/items/0/item_count` for a nested one, `""`
  for the whole body. The entries are sorted by pointer.
- A broken domain rule (a `DomainError`, such as an invalid recipient) is a **422** whose `code` is
  the domain error's code (`invalid_recipient`).
- Responses are parsed by their strict schema before they are written, so a field the schema does not
  list is a 500 instead of a leak.

## Pagination

A list answers one page at a time (`src/http/pagination.ts`):

- `limit`: 1 to 100 items, **50** by default. Anything else is a 422 pointing at `/limit`.
- `cursor`: where the page starts. It is the `next_cursor` of the page before, and is **opaque**: today
  it is base64url of the JSON `[created_at, id]` of the last item, but clients must only send it back.
  A cursor the API did not issue is a 422 pointing at `/cursor`.
- The body is `{"data": [...], "next_cursor": "..."}`; `next_cursor` is `null` on the last page.
- Every page but the last carries `Link: </v1/...?...&cursor=...>; rel="next"` (RFC 8288): the
  request's own path and query with `cursor` replaced, so following it keeps `limit` and the filters.
- Each list has one fixed order, and a page resumes strictly past the cursor in that order, so no
  item appears twice across pages. The orders differ, on purpose:

  | List | Order | Cursor holds | Why |
  | --- | --- | --- | --- |
  | `GET /v1/opt-outs` | (`created_at`, `id`), oldest first | `[created_at, id]` | a stable, complete export: an opt-out created while a client pages appears on a later page |
  | `GET /v1/messages` | (`created_at`, `id`) **descending**, newest first | `[created_at, id]` | what a client looks for is its latest messages; the order is that of the index `(account_id, created_at DESC, id DESC)`. A message created while a client pages lands before the first page and is not seen until it starts again |
  | `GET /v1/messages/{id}/events` | `seq`, oldest first | `["seq", seq]` | the history reads in the order it happened; `seq` alone orders the events of a message |
  | `GET /v1/webhooks` | (`created_at`, `id`), oldest first | `[created_at, id]` | as the opt-outs; an account has at most 10, so one page of the default size holds them all |
  | `GET /v1/webhooks/{id}/deliveries` | (`created_at`, `id`) **descending**, newest first | `[created_at, id]` | as the messages: what a client looks for is the latest deliveries, such as the one that just failed |

  A cursor of one list is refused (422 `/cursor`) by a list whose cursor holds something else.

## Conditional requests

A `GET` route that opts in (`isConditional` on the route) answers 200 with a **weak `ETag`**,
`W/"<base64url SHA-256 of the serialized body>"` (`src/http/etag.ts`). The hash is of the JSON the
client receives, so any change to the resource, or to which items a page holds, changes it.

- A request whose `If-None-Match` holds the current tag (weak comparison; `*` matches anything) gets
  **304** with no body and the same `ETag`.
- Only 200s are tagged; errors never carry an `ETag`.
- The document lists `If-None-Match` as an optional header parameter of every conditional route.
- Today: `GET /v1/opt-outs`, `GET /v1/opt-outs/{id}`, `GET /v1/messages`, `GET /v1/messages/{id}`,
  `GET /v1/messages/{id}/events`, `GET /v1/message-batches/{id}`, `GET /v1/webhooks/{id}/deliveries`
  and `GET /v1/webhooks/{id}/deliveries/{delivery_id}`.

### Strong ETags and `If-Match`

A resource with a `version` that every change raises (a webhook) is tagged instead with a **strong
`ETag`**, `"<version>"` (`strongEtag`), set by the handler on a route with `strongEtag`:

- A `GET` with `strongEtag` answers **304** with no body to an `If-None-Match` that holds the tag
  (`strongConditionalResponses`; still the weak comparison, as RFC 9110 prescribes for it). A write
  never answers 304.
- A write with `requiresIfMatch` reads `If-Match` with `expectedVersionsOf`: absent is **428**
  `precondition_required`; `*` accepts any version; otherwise the versions it lists, by the **strong
  comparison**, so a weak tag or a tag that holds no version never matches. A resource whose version
  is not among them is **412** `precondition_failed`.
- The document lists `If-Match` as a required header parameter, and the 412 and the 428, on every
  route with `requiresIfMatch`.
- Today: every webhook route but the list (which keeps its weak `ETag`); `PATCH` and `DELETE
  /v1/webhooks/{id}` require `If-Match`, since a delete based on a version the client never saw is as
  much a lost update as a patch, while the secret rotations honour it when sent and list it as an
  optional header with the 412.

## Opt-outs

An opt-out is a recipient an account must no longer send to on one channel.

- `POST /v1/opt-outs` takes `{"channel": "email" | "sms" | "push", "recipient": "..."}`. The recipient
  is **normalised** with the same parsers a message uses: an e-mail address keeps its local part and
  lower-cases its domain, a phone number becomes E.164 (`+55 11 98765-4321` → `+5511987654321`), a
  device token is trimmed. A recipient that does not parse for its channel is a 422
  `invalid_recipient`.
- Creating is **idempotent**: an opt-out is unique per account, channel and normalised recipient.
  The first request answers **201**; any later one, however the recipient is written, answers **200**
  with the stored opt-out, its `id` and `created_at` unchanged.
- An opt-out is `{"id", "channel", "recipient", "created_at"}`, with `recipient` normalised.
- `GET /v1/opt-outs` is paginated and accepts `channel` to list one channel only.
- Another account's opt-out id is a **404**, the same as an id that does not exist, for `GET` and
  `DELETE` alike: ids reveal nothing across accounts.
- `DELETE` answers **204** with no body; deleting again is a 404.

## Webhooks

A webhook is an endpoint of the account that receives the status events of its messages, signed with
the webhook's secret ([ADR 0016](adr/0016-webhooks-as-a-resource-per-message-routing-and-signatures-shared-with-the-dispatcher.md)).
Delivering them is the dispatcher's, in a later phase; these routes register and manage them.

- A webhook is `{"id", "url", "events", "enabled", "version", "previous_secret_expires_at",
  "created_at", "updated_at"}`. `url` is normalised; `events` is a sorted list of
  `message.<status>` (`message.delivered`, `message.failed`, ...) or `null` for every event type,
  those added later included; `previous_secret_expires_at` is when the secret the last rotation
  replaced stops signing, `null` without one.
- `POST /v1/webhooks` takes `{"url", "events"?, "enabled"?}` and answers **201**, with
  `Location: /v1/webhooks/{id}`, the strong `ETag` `"1"` and `secret` (`whsec_...`). The secret is answered **only** by the create and by a
  rotation; `GET` and the list never return it.
- `url` is `https` (or `http://localhost` when `NODE_ENV=development`), without user info or a
  fragment, at most 2048 characters: otherwise a 422 `invalid_webhook_url`. Its host must not be or
  resolve to a private or reserved address, and must resolve: otherwise a 422
  `webhook_url_not_allowed` (see [security.md](security.md)). Both checks run on a create and on a
  `PATCH` that changes `url`.
- An account has at most **10** live webhooks: the eleventh is a 422 `webhook_limit_reached`. A
  deleted webhook frees its slot.
- `PATCH /v1/webhooks/{id}` takes `application/merge-patch+json` only (`application/json` is a 415)
  with any of `url`, `events` and `enabled`; `"events": null` sets every event type. It requires
  `If-Match` (see [Strong ETags and `If-Match`](#strong-etags-and-if-match)) and answers **200** with
  the next version and its `ETag`; a patch that changes nothing answers the same version.
- `DELETE /v1/webhooks/{id}` requires `If-Match`, as `PATCH` does, and answers **204**; deleting
  again is a 404.
- `POST /v1/webhooks/{id}/secret-rotations`, without a body, answers **201**, since it creates a
  rotation, with the webhook, its new `secret` and the next version. The replaced secret still signs deliveries for 24 hours.
- Another account's webhook id is a **404** on every route, as an id that does not exist.

### Webhook deliveries

A webhook delivery is one status event owed to one webhook: the dispatcher posts it, retries it by
response class under a 24-hour deadline ([ADR 0019](adr/0019-webhook-delivery-retries-classified-by-response-under-a-24-hour-deadline.md)),
and records each post as an attempt (`src/http/routes/webhook-deliveries.ts`,
`src/application/webhook-deliveries.ts`). Three resources expose them:

- `GET /v1/webhooks/{id}/deliveries` lists the webhook's deliveries, **newest first** by
  (`created_at`, `id`), paginated (see [Pagination](#pagination)), with `Link` and `next_cursor`. A
  delivery in the list is `{"id", "webhook_id", "event_id", "event_type", "status", "attempts",
  "last_status_code", "reason", "available_at", "created_at", "updated_at"}`, without its attempts.
  `status` is `pending`, `delivered`, `failed` or `cancelled`.
- Two filters narrow it, and combine: `status`, one of the four statuses, and `event`, one of the
  `message.<status>` event types. Any other value is a **422** `validation_failed` pointing at
  `/status` or at `/event`.
- `GET /v1/webhooks/{id}/deliveries/{delivery_id}` answers the delivery with `attempt_history`:
  `[{"number", "at", "status_code", "reason", "duration_ms"}]`, one entry per post, oldest first.
  `attempts` stays the integer count of the posts; `attempt_history` lists them.
- Both reads carry a **weak `ETag`** and answer **304** to an `If-None-Match` that holds it (see
  [Conditional requests](#conditional-requests)): a delivery changes with every post, and has no
  version to make a strong tag of.
- `POST /v1/webhooks/{id}/deliveries/{delivery_id}/attempts`, without a body, asks for **one more
  attempt** of a `failed` delivery. It answers **202**, since the post happens later, in the
  dispatcher, with `Location: /v1/webhooks/{id}/deliveries/{delivery_id}` and the delivery as the
  body: `pending`, due now, `attempts` unchanged.
- The manual attempt gives the delivery exactly one more post and a new 24-hour deadline, counted
  from the request: a retryable failure of that post fails it again as `attempts_exhausted` instead
  of retrying it. Asking again once it has failed again gives it one more.
- A delivery that is not `failed` (`pending`, `delivered` or `cancelled`) is a **409**
  `delivery_not_failed`, with its status in `detail`. Of two concurrent attempts of one failed
  delivery, one answers 202 and the other 409, as the status is checked in the write that changes it.
- **404 rules**: an unknown webhook, another account's, or a deleted one is a 404 on all three
  routes; so is a delivery reached through another webhook of the same account, through another
  account, or after its webhook was deleted. The problem is the same as for a delivery id that does
  not exist, so an id reveals nothing. A deleted webhook's deliveries are never attempted again.

## Messages

- `POST /v1/messages` takes one message, its shape chosen by `channel`:

  ```json
  {
    "channel": "sms",
    "recipient": "+55 11 98765-4321",
    "content": { "text": "Your code is 1234" },
    "metadata": { "orderId": "A-1" },
    "scheduled_at": "2026-12-08T09:30:00Z",
    "expires_at": "2026-12-08T07:00:00-03:00",
    "webhook_ids": ["…"]
  }
  ```

  `content` is `{subject, text, html?}` for `email`, `{text}` for `sms`, `{title, body, data?}` for
  `push`. `metadata`, `scheduled_at`, `expires_at` and `webhook_ids` are optional. The recipient is normalised as for opt-outs.
- `expires_at` (RFC 3339 with an offset) is when the message stops being worth sending: past it,
  delivery fails it as `expired` instead of sending it. It must be after the time the message is
  due, its `scheduled_at` or now, else a **422** `validation_failed` at `/expires_at`. The global
  deadline, `MESSAGE_TTL_SECONDS` after the due time, still applies when it comes first
  ([ADR 0018](adr/0018-a-message-may-carry-its-own-expiry-under-the-global-deadline.md)).
- `webhook_ids` names the webhooks that receive the message's events: 1 to 10 distinct ids, else a
  422 `validation_failed` at `/webhook_ids`. Each must be an enabled webhook of the account: an
  unknown id, another account's, a deleted or a disabled one is a **422** `unknown_webhook` pointing
  at the first such id, `/webhook_ids/<i>`. Left out, every webhook of the account receives the
  events, each still filtered by its `events` ([ADR 0017](adr/0017-messages-may-name-their-webhooks-routing-filtered-at-each-event.md)).
  The ids are checked before the idempotency key, so a retry after a named webhook was disabled or
  deleted is a 422 too, not the stored response.
- The answer is **201** with `Location: /v1/messages/{id}` and the message: `id`, `status`,
  `channel`, `recipient`, `content` (an SMS adds `encoding` and `segments`; `html` is `null` when
  absent; push `data` is `{}`), `metadata`, `scheduled_at`, `expires_at`, `attempts`, `created_at`,
  `webhook_ids` (the ids as submitted, in their order, or `null` when it named none) and `events`
  (each `type`, `at`, `attempt`, `provider`, `reason`, oldest first). The list answers `webhook_ids`
  and `expires_at` too.
- `expires_at` in a representation is the **effective deadline**, never `null`: the earlier of the
  `expires_at` submitted and the global deadline, so a message submitted without one shows the
  global deadline. A webhook payload carries the message without it.
- A recipient the account opted out on that channel is still a **201**, with `status: "rejected"`
  and a last event whose `reason` is `opted_out`; it is never queued.
- `GET /v1/messages/{id}` answers the same representation, as it is now, with a weak `ETag`.
- `GET /v1/messages/{id}/events` answers the message's events a page at a time, oldest first by
  their position in the history: a queued message shows `accepted` then `queued`, an opted-out one
  `accepted` then `rejected` with `reason: "opted_out"`. Each event is `{type, at, attempt, provider,
  reason}`. Another account's message is a **404**.
- `GET /v1/messages` answers the account's messages a page at a time, **newest first** (see
  [Pagination](#pagination)), each without `events` (read them from the events route). Its filters
  combine:

  | Parameter | Keeps the messages |
  | --- | --- |
  | `status` | in this status: `accepted`, `queued`, `sending`, `sent`, `delivered`, `failed`, `rejected` |
  | `channel` | of this channel: `email`, `sms`, `push` |
  | `batch_id` | submitted in this batch, 1 to 128 characters: the messages the batch created, not those its items replayed |
  | `created_from` | created at or after this ISO 8601 date-time with an offset (inclusive) |
  | `created_to` | created before this date-time (exclusive) |

  A `created_from` at or after `created_to` is a 422 pointing at `/created_to`; an unknown status or
  channel, or a date-time without an offset, is a 422 pointing at its parameter.

## Message batches

- `POST /v1/message-batches` takes `{"messages": [...]}`: 1 to 1000 messages, each as
  `POST /v1/messages` takes it, plus an optional `idempotency_key` of its own.
- The answer is **201** with `Location: /v1/message-batches/{id}` whatever became of the items,
  **never 207**: the status says the batch was stored, and each item has its own result.

  ```json
  {
    "id": "…", "item_count": 3, "accepted_count": 1, "replayed_count": 0,
    "rejected_count": 1, "invalid_count": 1, "created_at": "2026-12-08T10:00:00.000Z",
    "results": [
      { "outcome": "accepted", "message_id": "…", "problem": null },
      { "outcome": "invalid", "message_id": null, "problem": {
          "type": "urn:message-gateway:problem:invalid_recipient", "title": "Unprocessable Entity",
          "status": 422, "code": "invalid_recipient", "detail": "…",
          "errors": [{ "pointer": "/messages/1/recipient", "detail": "…" }] } },
      { "outcome": "rejected", "message_id": "…", "problem": null }
    ]
  }
  ```

  | Outcome | The item |
  | --- | --- |
  | `accepted` | is a new message, queued |
  | `rejected` | is a new message whose recipient opted out, refused at once (as a single submission would be) |
  | `replayed` | carried a key used before for the same message, which is not created again; `message_id` is that message's |
  | `invalid` | broke a rule; no message, and `problem` says why, as problem details without a `request_id`, its pointer into the item: `/messages/3/recipient`, `/messages/3/content`, `/messages/3/idempotency_key`, `/messages/3/expires_at` (`validation_failed`), `/messages/3/webhook_ids/1` (`unknown_webhook`), or `/messages/3` for the item as a whole |

  The four counts add up to `item_count`, and `results` is in the order of the request.
- An item's `idempotency_key` is checked as a single submission's key ([Idempotency](#idempotency)):
  the keys share one namespace, so a key used for `POST /v1/messages` and the same message is a
  replay, another message under it is `invalid` with `idempotency_key_reused`, and a single
  submission under a batch item's key replays that item's message. Two items of a batch with the
  same key behave as two submissions in order. An item key held by a request still running makes
  the whole batch a **409**.
- An item's `expires_at` follows the rules of a single message's: one not after the item's due time
  makes that item `invalid` with `validation_failed`, and the other items go on.
- An item's `webhook_ids` follow the rules of a single message's: an id that is not an enabled
  webhook of the account makes that item `invalid` with `unknown_webhook`, and the other items go on.
  The account's webhooks are read once per batch, and only when some item names one.
- Only a batch that is wrong as a whole fails: no `Idempotency-Key` (400), a body that does not
  match the schema, no item or more than 1000 (422 at `/messages`).
- `GET /v1/message-batches/{id}` answers the same representation, with a weak `ETag`. The messages
  a batch created are listed with `GET /v1/messages?batch_id={id}`.

## Provider callbacks

`POST /v1/providers/{provider}/callbacks` is where a provider reports what became of a message it
accepted, naming it by the id it gave it
([ADR 0014](adr/0014-provider-callbacks-signed-with-hmac-over-the-timestamp-and-raw-body.md)).

```http
POST /v1/providers/sms_primary/callbacks
Content-Type: application/json
X-Callback-Timestamp: 1796637600
X-Callback-Signature: sha256=<hex of HMAC-SHA256(secret, "1796637600." + raw body)>

{"provider_message_id": "sms_primary_42", "status": "failed", "reason": "handset_unreachable"}
```

- **Public**: registered with `isPublic: true`, so no API key, no IP or account rate limit, no
  backpressure, and no security requirement in the document. The signature authenticates the
  provider instead: the HMAC-SHA256 of `<timestamp>.<raw body>` under
  `PROVIDER_<NAME>_CALLBACK_SECRET`, as `sha256=<hex>`; the raw body is the bytes sent, kept by the
  JSON parser before it parses them.
- **Order of checks**: the JSON is parsed (unreadable: **400**), then the route's `preValidation`
  hook checks the provider (unknown: **404**) and the signature (**401** `invalid_signature`, without
  `WWW-Authenticate`: a provider without a secret, a missing or malformed header, a timestamp further
  than `CALLBACK_TIMESTAMP_TOLERANCE_SECONDS` from now in either direction, or a signature that does
  not match). Only then is the body validated against its strict schema (**422**), so a forged
  callback never learns the schema.
- **Body**: `provider_message_id` (1 to 256 characters), `status` (`delivered` or `failed`) and an
  optional `reason` (1 to 200 characters) for a failure, `provider_reported_failure` when left out.
- **Answer**: **204** whenever the callback is authentic. A `sent` message whose last provider and
  provider message id match moves to `delivered`, or to `failed` with the reason, with one new event.
  Anything else changes nothing and is still a 204: a duplicate callback, one for a message already
  `delivered` or `failed`, or an id no message has. A provider that resends gets the answer it
  expects, and learns nothing about which ids exist.

## Idempotency

Every `POST /v1/messages` and `POST /v1/message-batches` needs an `Idempotency-Key` header: any text of 1 to 255 characters the
client chooses, such as a UUID per logical message ([ADR 0005](adr/0005-idempotency-stored-with-the-response.md)).

| Case | Answer |
| --- | --- |
| No `Idempotency-Key` | **400** `idempotency_key_missing` |
| An empty key, or one over 255 characters | **422** `invalid_idempotency_key` |
| A key the account has not used | the submission runs; its response is stored with the key in the same transaction |
| The same key again, with the same request | the **stored response, byte for byte**: same status, same `Location`, same body |
| The same key with a different request | **422** `idempotency_key_reused` |
| The same key while the first request is still running | **409** `idempotency_key_in_flight` with `Retry-After: 1` |

- "The same request" is compared by fingerprint, after normalisation: the phone number written with
  separators, or metadata keys in another order, are the same request.
- Keys are per account: two accounts may use the same key.
- The key of a batch lives in a namespace of its own: the same text used as a batch key and as a
  message key stands for two unrelated requests. A batch's fingerprint covers its items as sent, in
  order, with their keys.
- A request refused before the transaction (validation, a domain rule) stores nothing, so the key
  can be used again once the request is fixed.
- A key is kept for at least 24 hours: maintenance deletes the keys stored before that, so a retry
  more than 24 hours after the first request may run as a new submission.

## Errors: problem details

Every error is RFC 9457 problem details, built in `src/http/problem.ts` by one error handler and the
not-found handler:

```json
{
  "type": "urn:message-gateway:problem:validation_failed",
  "title": "Unprocessable Entity",
  "status": 422,
  "detail": "the request does not match its schema; see errors",
  "code": "validation_failed",
  "request_id": "6f1c2a7e-0d4b-4e8a-9a51-3f0c8f1d2b61",
  "errors": [{ "pointer": "/foo", "detail": "unknown property" }]
}
```

| Status | `code` | When |
| --- | --- | --- |
| 400 | `malformed_request` | the body is not valid JSON, or another client error Fastify raises |
| 400 | `idempotency_key_missing` | a submission without `Idempotency-Key` |
| 401 | `unauthenticated` | no valid API key (with `WWW-Authenticate: Bearer`) |
| 401 | `invalid_signature` | a provider callback whose signature, timestamp or provider secret does not check out (no `WWW-Authenticate`) |
| 404 | `not_found` | no route answers the path, or the resource does not exist |
| 405 | `method_not_allowed` | the path exists with other methods (listed in `Allow`) |
| 406 | `not_acceptable` | the client does not accept JSON |
| 409 | `idempotency_key_in_flight` | another request with the same idempotency key is running (with `Retry-After: 1`) |
| 409 | `delivery_not_failed` | a manual attempt of a webhook delivery that is not `failed` (no `Retry-After`) |
| 413 | `payload_too_large` | the body is over Fastify's limit |
| 412 | `precondition_failed` | the resource's version is not one the `If-Match` names |
| 415 | `unsupported_media_type` | the body is not `application/json`, or not a media type the route lists |
| 422 | `validation_failed` or a domain code | the request does not match its schema, or breaks a domain rule (such as `invalid_idempotency_key`) |
| 422 | `idempotency_key_reused` | an idempotency key used again for a different request |
| 422 | `unknown_webhook` | a submission names a webhook id that is not an enabled webhook of the account; `errors[]` points at it |
| 422 | `webhook_limit_reached` | the account already has as many live webhooks as it may |
| 422 | `webhook_url_not_allowed` | a webhook URL that resolves to a private or reserved address |
| 428 | `precondition_required` | a write that requires `If-Match` sent without it |
| 429 | `rate_limited` | the client IP or the account is over its rate limit (with `Retry-After`; see [Rate limits](#rate-limits)) |
| 500 | `internal_error` | anything unexpected; the body says nothing about the cause, the log has it |
| 503 | `rate_limiter_unavailable` | the rate limiter does not answer and `RATE_LIMIT_FAIL_CLOSED` is set (with `Retry-After: 1`) |
| 503 | `queue_lagging` | a `POST` under `/v1/` while the oldest due outbox work is older than `MAX_QUEUE_LAG_SECONDS` (with `Retry-After: 10`; see [Backpressure](#backpressure)) |

- `code` is stable and meant for clients to branch on; `title` and `detail` are for people and may
  change. `type` is `urn:message-gateway:problem:<code>`.
- `errors[]` is present only when there are field errors (422).
- Application errors (`ApplicationError` in `src/application/errors.ts`) carry a `code` that maps to a
  status: `unauthenticated` → 401, `invalid_signature` → 401, `not_found` → 404, `idempotency_key_in_flight` → 409 (with
  `Retry-After`), `delivery_not_failed` → 409, `idempotency_key_reused` → 422, `precondition_failed` → 412,
  `unknown_webhook` → 422, `webhook_limit_reached` → 422, `webhook_url_not_allowed` → 422. An
  application error with a `field` (`unknown_webhook`) also answers `errors[]`, its pointer that
  field in snake_case: `webhookIds/1` is `/webhook_ids/1`.

Successes are 200, **201** when a request created the resource, **202** when it was accepted for
work done later (a manual attempt of a webhook delivery), **204** when there is no body
(`DELETE`), and **304** for a conditional `GET`, or one with a strong `ETag`, whose tag still matches.

## Request id

- A client may send `X-Request-Id`; one matching `^[A-Za-z0-9._-]{1,128}$` is used as the request's
  id. Anything else, or no header, gets a new UUID. An invalid id is replaced, never refused and never
  echoed.
- Every response carries the id in `X-Request-Id`, errors included, and every problem body carries
  it in `request_id`. The server log lines of the request carry it as `reqId`.

## The OpenAPI document

- Written from the route registry: each route's zod schemas become JSON Schema 2020-12 through
  `z.toJSONSchema`, with property names renamed to snake_case. The document adds the problem schema
  (`#/components/schemas/Problem`), the `apiKey` Bearer security scheme, and the problem responses
  each operation may answer (406 and 500 everywhere, 401, 429 and 503 behind authentication,
  400/415/422 with a body, plus the route's own). A 401 documents `WWW-Authenticate`, a 409, a 429
  and the 503 of an authenticated route `Retry-After`. The responses of an authenticated operation
  document `RateLimit` and `RateLimit-Policy`, except its 401, 406 and 503; the 503 of a `POST`
  under `/v1/` documents them too, as `queue_lagging` carries them, and its `Retry-After` names both
  values. A route's `problemHeaders` replaces the headers of a problem status for that route alone:
  the provider callback's 401 documents none, and the 409 of a webhook delivery's manual attempt
  documents the rate limit headers without `Retry-After`.
- Request headers are parameters `in: header`: those a route lists in `requestHeaders`
  (`Idempotency-Key`, required, 1 to 255 characters; `X-Callback-Timestamp` and
  `X-Callback-Signature`, required, on the provider callback), `If-None-Match` on conditional
  routes and on a `GET` with a strong `ETag`, and `If-Match`, required, on a route with
  `requiresIfMatch`.
- A request body is documented under each media type of the route's `bodyMediaTypes`
  (`application/json` when left out).
- `npm run lint:openapi` dumps the document (`scripts/openapi-dump.ts`) and lints it with Redocly's
  recommended rules; it is part of `npm run gate`.
- Every HTTP integration test calls through `ConformantClient`
  (`test/integration/http/openapi-conformance.ts`), which fails a test whose response is not in the
  document or does not match its schema.

## Adding a route

1. Write the request and response schemas in camelCase with `z.strictObject`.
2. Register it with `routes.add(app, { method, url, operationId, summary, tag, params?, query?,
   body?, result?, statuses, headers?, isConditional?, strongEtag?, requiresIfMatch?, bodyMediaTypes?,
   problems?, problemHeaders?, preValidation?, handler })` in a module under
   `src/http/routes/`, called from `buildApp`. `params` and `query` are strict `z.strictObject`s and are
   documented as OpenAPI parameters; leave `result` out for a route that answers no body (204);
   `headers` documents the response headers, `requestHeaders` the request headers it reads;
   `isConditional` adds the `ETag`, `If-None-Match` and the 304; `strongEtag` documents the strong
   `ETag` the handler sets (and, on a `GET`, `If-None-Match` and the 304); `requiresIfMatch` adds
   `If-Match`, the 412 and the 428; `bodyMediaTypes` lists the body's media types. A free-form map in a schema is
   wrapped in `freeFormMap`.
3. The handler receives the validated camelCase `body`, `params` and `query`, and returns
   `{ status, body, headers? }` with a status listed in `statuses` (`body: undefined` without a
   `result`). A list uses `paginationQuery`, `pageSchema` and `nextPageLink` from `pagination.ts`.
4. Throw a `DomainError` or an `ApplicationError` for refusals; never build an error response by hand.
   A route that must send bytes prepared elsewhere (the stored response of an idempotent submission)
   documents itself with `routes.describe`, registers with `app.route` and the same zod body schema,
   and serializes with `serializerFor(resultSchema)` so its bytes are what the serializer would write.
5. Test it in `test/integration/http/` through the conformance client, and list it in the README.
