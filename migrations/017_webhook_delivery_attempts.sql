-- Every post of a webhook delivery (ADR 0016): one row per attempt, written by
-- the dispatcher in the transaction that settles or requeues the delivery, and
-- only when that settle's claim still held, so a lost claim records nothing.
-- The attempt number is the delivery's attempts counter after the settle, so
-- (delivery_id, attempt) is unique and numbered from 1 without gaps.
--
-- No index for the 24-hour deadline of webhook_deliveries: the dispatcher reads
-- created_at from the row it claimed, through webhook_deliveries_pending_available_at,
-- and never searches by it.
--
-- Not partitioned, as webhook_deliveries is not; retention of both is TD-16.
CREATE TABLE webhook_delivery_attempts (
  delivery_id text        NOT NULL REFERENCES webhook_deliveries(id),
  attempt     integer     NOT NULL CHECK (attempt >= 1),
  at          timestamptz NOT NULL,
  status_code integer     NULL,
  reason      text        NULL,
  duration_ms integer     NOT NULL CHECK (duration_ms >= 0),
  PRIMARY KEY (delivery_id, attempt)
);

COMMENT ON TABLE webhook_delivery_attempts IS
  'Every post of a webhook delivery, one row per attempt, written with the settle or requeue it led to.';
COMMENT ON COLUMN webhook_delivery_attempts.delivery_id IS
  'The webhook delivery the attempt posted.';
COMMENT ON COLUMN webhook_delivery_attempts.attempt IS
  'The number of the attempt, from 1: the delivery''s attempts counter once this attempt is counted.';
COMMENT ON COLUMN webhook_delivery_attempts.at IS
  'When the post started.';
COMMENT ON COLUMN webhook_delivery_attempts.status_code IS
  'The HTTP status the receiver answered with, or null when no answer arrived.';
COMMENT ON COLUMN webhook_delivery_attempts.reason IS
  'Why the attempt did not succeed, such as timeout or blocked_destination, or null when it did.';
COMMENT ON COLUMN webhook_delivery_attempts.duration_ms IS
  'How long the post took, in whole milliseconds.';
