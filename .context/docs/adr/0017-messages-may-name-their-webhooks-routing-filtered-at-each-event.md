# 0017. Messages may name their webhooks; routing filtered at each event

- Status: accepted
- Date: 2026-12-10
- Amends: [0016](0016-webhooks-as-a-resource-per-message-routing-and-signatures-shared-with-the-dispatcher.md), section "Per-message routing, at dispatch"

## Context

[ADR 0016](0016-webhooks-as-a-resource-per-message-routing-and-signatures-shared-with-the-dispatcher.md)
sends the events of a message to every enabled webhook of its account whose `events` match. An
account may register up to 10 webhooks, and a client that registers one per integration (a CRM, a
support desk, an analytics sink) wants the events of a message to reach only the integrations that
sent it. With routing by account alone, it has to filter on the receiving side, and every receiver
sees every message.

The question is how a message chooses its receivers without losing what 0016 gave: a disable or a
delete takes effect at once, and the fan-out of an event is bounded.

## Options

1. **Keep routing by account** (0016 as it is). Simple, but every receiver sees every message.
2. **A list of webhooks per message, resolved once at submission** into the receivers of every
   event. A webhook disabled or deleted later would still receive the events of the messages that
   named it, which is what 0016 rejected.
3. **An optional list of webhook ids per message, filtered at each event.** The list narrows the
   receivers; each event still applies each webhook's `events` and liveness as they stand then.

## Decision

Option 3.

- A message may carry `webhook_ids`: 1 to 10 distinct webhook ids (`MESSAGE_WEBHOOK_IDS_MAX`, equal
  to the most webhooks an account may have). Left out, it is `null`, which means "not named".
- **At every status event**, the receivers are the webhooks the message names or, when it names
  none, every webhook of its account, as 0016 says. Each is then filtered by its `events` and its
  liveness (enabled, not deleted) **as they stand at the event**. So a disable or a delete still
  takes effect at once, and the fan-out stays at most 10.
- The receivers of an event are written as `webhook_deliveries` rows **in the transaction of the
  event**, so an event and the deliveries it owes commit or roll back together, as the outbox does
  for a send (ADR 0002). That table and its writes come with the delivery of webhooks.
- The ids are stored on the message, in `messages.webhook_ids text[] NULL` (migration 014), with a
  CHECK of 1 to 10 entries. There is no foreign key: webhooks are soft-deleted, so a row a message
  names stays, and `messages` is partitioned by month.
- **At submission**, each named id must be an enabled, live webhook of the account, or the request
  is refused with 422 `unknown_webhook`. The webhooks are read once per request, **before** the
  submission transaction and only when an id is named, so a submission without ids costs nothing
  more and the transaction holds no extra read.
- The idempotency fingerprint of a message includes its `webhook_ids` only when it names some, so
  the fingerprints stored before this change keep matching. Their order counts.

## Consequences

- A client can route each message to the integrations that care about it, and still keep the
  account-wide behaviour by naming none.
- The check at submission is outside the transaction: a webhook disabled between the check and the
  commit is accepted at submission, and then filtered out at each event. The filter at dispatch is
  what guarantees the routing; the check at submission only refuses mistakes early.
- Because the check runs before the idempotency lookup, a replay with the same key and the same body
  after a named webhook was disabled or deleted answers 422 `unknown_webhook`, not the stored
  response. A client that replays after changing its webhooks sees the change; this is accepted as
  the cheaper order, since the lookup needs the transaction and the check must stay out of it.
- A message whose named webhooks were all disabled or deleted has no receiver for its later events.
  That is the intent of naming them.
- The storage and the domain (`Message.webhookIds`, the fingerprint, migration 014) land first, with
  submissions still writing `null`; the submission checks and the API field come next (#107), and
  the `webhook_deliveries` rows with the delivery of webhooks.
