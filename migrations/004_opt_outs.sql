-- The recipients an account must no longer send to, per channel. The CHECKs
-- repeat the rules of src/domain/opt-out.ts: the 128-character id limit is
-- IDENTIFIER_MAX_LENGTH, the recipient is stored normalised (an e-mail
-- address with its domain lower-cased, a phone number in E.164, a trimmed
-- device token) and is never longer than the longest device token.
--
-- A large table: created_at is part of the primary key, so the table can be
-- partitioned by it later (#10) without changing the key.
CREATE TABLE opt_outs (
  id          text        NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  account_id  text        NOT NULL REFERENCES accounts(id),
  channel     text        NOT NULL CHECK (channel IN ('email', 'sms', 'push')),
  recipient   text        NOT NULL CHECK (length(recipient) BETWEEN 1 AND 4096 AND recipient = btrim(recipient)),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at),
  -- One opt-out per recipient and channel: creating it again finds this row.
  UNIQUE (account_id, channel, recipient)
);

-- Listing an account's opt-outs in (created_at, id) order, the order the
-- cursor pages through, optionally narrowed to one channel.
CREATE INDEX opt_outs_account_channel_created ON opt_outs (account_id, channel, created_at, id);
