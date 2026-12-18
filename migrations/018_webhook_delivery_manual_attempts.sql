-- The attempt limit and the deadline of a webhook delivery, when they are its
-- own (ADR 0019, amended by #91): a manual attempt renews both, so a delivery
-- that ran out of attempts or past its 24 hours gets one more post.
--
-- attempt_limit is the highest attempt number allowed; NULL means the
-- dispatcher's WEBHOOK_MAX_ATTEMPTS. deadline_at is the last moment a retry may
-- be due; NULL means created_at plus 24 hours. Existing rows keep NULL in both
-- and behave as before, so there is no backfill.
--
-- No index: the dispatcher reads both from the row it claimed, through
-- webhook_deliveries_pending_available_at, and never searches by them.
ALTER TABLE webhook_deliveries
  ADD COLUMN attempt_limit integer     NULL CHECK (attempt_limit >= 1),
  ADD COLUMN deadline_at   timestamptz NULL;

COMMENT ON COLUMN webhook_deliveries.attempt_limit IS
  'The highest attempt number the delivery may reach, set by a manual attempt; null means WEBHOOK_MAX_ATTEMPTS.';
COMMENT ON COLUMN webhook_deliveries.deadline_at IS
  'The last moment a retry of the delivery may be due, set by a manual attempt; null means created_at plus 24 hours.';
