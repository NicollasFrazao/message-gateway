-- The retention of webhook deliveries (#58, TD-16): maintenance deletes the
-- deliveries delivered more than 30 days ago, with their attempts, a batch at a
-- time. A delivered row is final (no claim, settle or requeue touches it again),
-- so its updated_at is the moment it was delivered.
--
-- Pending and failed deliveries are kept whatever their age: a pending one is
-- still owed, and a failed one may still be retried by hand. Cancelled ones are
-- kept as well, as the retention covers only delivered ones.
--
-- Partial, as no other status is ever deleted by age: the cleanup walks the
-- delivered rows oldest first and stops at the first one inside the 30 days.
CREATE INDEX webhook_deliveries_delivered_updated_at
  ON webhook_deliveries (updated_at)
  WHERE status = 'delivered';

COMMENT ON INDEX webhook_deliveries_delivered_updated_at IS
  'The retention of delivered webhook deliveries: delivered rows, oldest updated_at first.';
