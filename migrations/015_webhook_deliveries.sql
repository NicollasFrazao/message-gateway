-- The deliveries a status event owes the webhooks that receive it (ADR 0016,
-- ADR 0017): one row per receiving webhook and event, written in the
-- transaction of the event, so an event and its deliveries commit or roll back
-- together, as the outbox does for a send (ADR 0002). The dispatcher drains the
-- pending rows, earliest available_at first.
--
-- message_id and message_created_at name the message without a foreign key:
-- messages is partitioned by month (ADR 0011), and a key on it would block the
-- drop of an old month's partition. webhook_id does reference webhooks, which
-- are soft-deleted and never removed.
--
-- The claim columns follow the outbox's (010): a row is claimed by a
-- dispatcher, with the end of its lease and a fencing token, or not at all;
-- half a claim is never valid.
--
-- Not partitioned, and not covered by the monthly retention yet: whether to
-- partition it or drop its old rows by month is TD-16.
CREATE TABLE webhook_deliveries (
  id                 text        PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  account_id         text        NOT NULL,
  webhook_id         text        NOT NULL REFERENCES webhooks(id),
  event_id           text        NOT NULL CHECK (length(event_id) BETWEEN 1 AND 128),
  event_type         text        NOT NULL CHECK (event_type LIKE 'message.%'),
  message_id         text        NOT NULL,
  message_created_at timestamptz NOT NULL,
  payload            jsonb       NOT NULL,
  attempts           integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at       timestamptz NOT NULL,
  status             text        NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'delivered', 'failed', 'cancelled')),
  last_status_code   integer     NULL,
  reason             text        NULL,
  locked_until       timestamptz NULL,
  claim_token        uuid        NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT webhook_deliveries_claim_complete CHECK ((locked_until IS NULL) = (claim_token IS NULL))
);

-- The dispatcher's drain: the pending rows, earliest due first. Partial, as a
-- settled row is never claimed again.
CREATE INDEX webhook_deliveries_pending_available_at
  ON webhook_deliveries (available_at)
  WHERE status = 'pending';

-- The deliveries of one webhook in (created_at, id) order: the cancel on
-- delete and a list of a webhook's deliveries read it.
CREATE INDEX webhook_deliveries_webhook_created
  ON webhook_deliveries (webhook_id, created_at, id);

COMMENT ON COLUMN webhook_deliveries.event_id IS
  'The id of the status event, the same for every webhook that receives it; sent as the delivery''s id.';
COMMENT ON COLUMN webhook_deliveries.payload IS
  'The body posted to the webhook, in snake_case: { id, event, created_at, data: { message } }.';
COMMENT ON COLUMN webhook_deliveries.locked_until IS
  'The end of the lease of the dispatcher that claimed the row, or null when it is not claimed. Past it, the row may be claimed again.';
COMMENT ON COLUMN webhook_deliveries.claim_token IS
  'The fencing token of the current claim, or null when it is not claimed. A settle or a retry must name it.';
COMMENT ON INDEX webhook_deliveries_pending_available_at IS
  'The dispatcher''s drain: pending rows, earliest available_at first.';
COMMENT ON INDEX webhook_deliveries_webhook_created IS
  'The deliveries of one webhook in (created_at, id) order.';
