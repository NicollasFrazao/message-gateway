-- The drain's claims on outbox rows (ADR 0007). A consumer claims a due row by
-- setting locked_until, the end of its lease, and claim_token, a new uuid that
-- fences everything it later does to the row: an ack, a retry or a release
-- applies only while the token is still the one it claimed with. A row whose
-- lease has passed is due again, so a crashed consumer's rows come back on
-- their own, and its late verdict, under a token since replaced, changes nothing.
--
-- A row is claimed (both set) or not (both null); half a claim is never valid.
-- No index is added: the claim walks outbox_available_at, earliest first, and
-- filters the leased rows, which are at most the consumers' total concurrency.

ALTER TABLE outbox
  ADD COLUMN locked_until timestamptz NULL,
  ADD COLUMN claim_token  uuid        NULL,
  ADD CONSTRAINT outbox_claim_complete CHECK ((locked_until IS NULL) = (claim_token IS NULL));

COMMENT ON COLUMN outbox.locked_until IS
  'The end of the lease of the consumer that claimed the row, or null when it is not claimed. Past it, the row may be claimed again.';
COMMENT ON COLUMN outbox.claim_token IS
  'The fencing token of the current claim, or null when it is not claimed. An ack, retry or release must name it.';

COMMENT ON INDEX outbox_pkey IS
  'Primary key: one outbox row per message. The drain acks, retries and releases a claimed row by it, fenced by its claim token.';
