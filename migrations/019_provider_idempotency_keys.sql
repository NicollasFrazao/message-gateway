-- The idempotency of the sends to a real provider (#128, #142): one row per
-- provider and idempotency key, so a send the worker repeats after a crash or a
-- lost lease never reaches the provider twice once it was answered.
--
-- A worker claims the key before calling the provider: the row is inserted as
-- claimed, with a claim that expires at claim_expires_at. The answer settles it,
-- as accepted with the provider message id or as permanent_error with the
-- reason; a transient answer releases it, deleting the row, so the next attempt
-- claims it again. A claim past claim_expires_at is taken over by the next
-- claimer, which overwrites claimed_at; claimed_at is the fence of the settle
-- and the release, so a holder whose claim was taken over changes nothing.
--
-- The idempotency key is the one the drain already sends, messageId:attempt.
-- No index beyond the primary key: every statement reads one row by it.
CREATE TABLE provider_idempotency_keys (
  provider            text        NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_]*$'),
  idempotency_key     text        NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 255),
  status              text        NOT NULL CHECK (status IN ('claimed', 'accepted', 'permanent_error')),
  provider_message_id text        NULL CHECK (char_length(provider_message_id) BETWEEN 1 AND 256),
  reason              text        NULL CHECK (char_length(reason) BETWEEN 1 AND 256),
  claimed_at          timestamptz NOT NULL,
  claim_expires_at    timestamptz NOT NULL,
  PRIMARY KEY (provider, idempotency_key),
  CONSTRAINT provider_idempotency_keys_claim_window CHECK (claim_expires_at > claimed_at),
  CONSTRAINT provider_idempotency_keys_outcome CHECK (
    CASE status
      WHEN 'claimed' THEN provider_message_id IS NULL AND reason IS NULL
      WHEN 'accepted' THEN provider_message_id IS NOT NULL AND reason IS NULL
      WHEN 'permanent_error' THEN provider_message_id IS NULL AND reason IS NOT NULL
      -- Another status is the status check's to refuse.
      ELSE true
    END
  )
);

COMMENT ON TABLE provider_idempotency_keys IS
  'The sends to a provider, one row per provider and idempotency key: claimed while in flight, then settled with the answer.';
COMMENT ON COLUMN provider_idempotency_keys.provider IS
  'The configured name of the provider the send goes to.';
COMMENT ON COLUMN provider_idempotency_keys.idempotency_key IS
  'The idempotency key of the send, messageId:attempt.';
COMMENT ON COLUMN provider_idempotency_keys.status IS
  'claimed while a worker holds the send, accepted or permanent_error once the provider answered.';
COMMENT ON COLUMN provider_idempotency_keys.provider_message_id IS
  'The id the provider gave the accepted send; null unless accepted.';
COMMENT ON COLUMN provider_idempotency_keys.reason IS
  'Why the provider refused the send for good; null unless permanent_error.';
COMMENT ON COLUMN provider_idempotency_keys.claimed_at IS
  'When the current claim was taken; the fence of the settle and the release.';
COMMENT ON COLUMN provider_idempotency_keys.claim_expires_at IS
  'When the claim may be taken over by another claimer, if the send is still claimed.';
