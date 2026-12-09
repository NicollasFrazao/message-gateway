-- The id a provider gives a message it accepted. A provider's status callback
-- names the message by this id, so delivery stores it when the message is sent.
-- Null until then, and for every message sent before this migration.
--
-- The CHECK mirrors the domain's PROVIDER_MESSAGE_ID_MAX_LENGTH: 1 to 256
-- characters. No index yet: the lookup by provider and provider message id
-- lands with the callbacks, its only caller, and its index with it.

ALTER TABLE messages
  ADD COLUMN provider_message_id text NULL,
  ADD CONSTRAINT messages_provider_message_id_length
    CHECK (char_length(provider_message_id) BETWEEN 1 AND 256);

COMMENT ON COLUMN messages.provider_message_id IS
  'The id the provider of the accepted attempt gave the message, or null until it is sent. Status callbacks name the message by it.';
