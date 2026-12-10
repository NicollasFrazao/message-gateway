-- The webhooks a message names, which receive its status events (ADR 0017).
-- NULL means the message named none: every webhook of its account receives its
-- events, as ADR 0016 says. Every message stored before this migration stays NULL.
--
-- The CHECK mirrors the domain's MESSAGE_WEBHOOK_IDS_MAX: a list, when there is
-- one, holds 1 to 10 ids. No foreign key: webhooks are soft-deleted, so a row a
-- message names stays, and messages are partitioned by month. Whether an id is a
-- live webhook of the account is checked at submission and again at each event.

ALTER TABLE messages
  ADD COLUMN webhook_ids text[] NULL,
  ADD CONSTRAINT messages_webhook_ids_cardinality
    CHECK (webhook_ids IS NULL OR cardinality(webhook_ids) BETWEEN 1 AND 10);

COMMENT ON COLUMN messages.webhook_ids IS
  'The webhooks that receive the message''s events, in the order submitted, or null when it named none and every webhook of the account receives them.';
