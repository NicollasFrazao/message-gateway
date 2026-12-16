-- When a message stops being worth sending, as its submission named it. Delivery
-- fails a message as expired at the earlier of this and the global deadline,
-- MESSAGE_TTL_SECONDS after it is due. NULL means the message named none and only
-- the global deadline applies; every message stored before this migration stays NULL.
--
-- No CHECK against scheduled_at or created_at: the domain refuses an expiry that is
-- not after the due time when the message is created, and a stored one is trusted.
-- Added to the partitioned parent, so every monthly partition carries it.

ALTER TABLE messages
  ADD COLUMN expires_at timestamptz NULL;

COMMENT ON COLUMN messages.expires_at IS
  'When the message stops being worth sending, or null when it named none and only the global deadline applies.';
