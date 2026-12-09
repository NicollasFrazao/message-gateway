-- A provider's status callback names the message by the provider and the id
-- the provider gave it (011), not by the message's key: the lookup reads
-- messages by (last_provider, provider_message_id). Without an index it would
-- read every monthly partition whole.
--
-- Partial: a message has no provider message id until it is sent, and the
-- lookup's `provider_message_id = $n` implies `provider_message_id IS NOT
-- NULL`. The key has no partition column, so every partition's index is
-- probed; the lookup keeps the newest match. Created on the parent, so every
-- partition, present and future, gets its own.
CREATE INDEX messages_provider_message
  ON messages (last_provider, provider_message_id)
  WHERE provider_message_id IS NOT NULL;
