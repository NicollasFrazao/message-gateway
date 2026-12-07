-- The submission path: messages, their recorded status changes, the outbox
-- the worker drains, and the idempotency keys that make a submission safe to
-- retry. All four are written in one transaction by submitMessage (ADR 0002,
-- ADR 0005). The CHECKs repeat the rules of src/domain/: the 128-character id
-- limit is IDENTIFIER_MAX_LENGTH, the statuses are MessageStatus, the
-- recipient is stored normalised, and an idempotency key has 1 to 255
-- characters (IDEMPOTENCY_KEY_MAX_LENGTH).
--
-- messages, message_events and outbox are large tables: the message's
-- created_at is part of each primary key, so they can be partitioned by it
-- later (#10) without changing the keys.

CREATE TABLE messages (
  id             text        NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  account_id     text        NOT NULL REFERENCES accounts(id),
  -- The batch a message was submitted in, once batches exist. No foreign key:
  -- a batch is a label on its messages, not a row they depend on.
  batch_id       text        NULL CHECK (batch_id IS NULL OR length(batch_id) BETWEEN 1 AND 128),
  channel        text        NOT NULL CHECK (channel IN ('email', 'sms', 'push')),
  recipient      text        NOT NULL CHECK (length(recipient) BETWEEN 1 AND 4096 AND recipient = btrim(recipient)),
  content        jsonb       NOT NULL CHECK (jsonb_typeof(content) = 'object'),
  metadata       jsonb       NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(metadata) = 'object'),
  status         text        NOT NULL CHECK (status IN ('accepted', 'queued', 'sending', 'sent', 'delivered', 'failed', 'rejected')),
  attempts       integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_provider  text        NULL,
  scheduled_at   timestamptz NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at)
);

-- Listing an account's messages, newest first, in the order a cursor pages
-- through them.
CREATE INDEX messages_account_created ON messages (account_id, created_at DESC, id DESC);

-- Every status change of a message, in order (ADR 0004). Append-only: the
-- trigger below refuses UPDATE and DELETE, so the history cannot be rewritten.
CREATE TABLE message_events (
  message_id          text        NOT NULL,
  message_created_at  timestamptz NOT NULL,
  seq                 integer     NOT NULL CHECK (seq >= 1),
  type                text        NOT NULL CHECK (type IN ('accepted', 'queued', 'sending', 'sent', 'delivered', 'failed', 'rejected')),
  at                  timestamptz NOT NULL,
  attempt             integer     NULL CHECK (attempt IS NULL OR attempt >= 1),
  provider            text        NULL,
  reason              text        NULL,
  PRIMARY KEY (message_id, message_created_at, seq),
  FOREIGN KEY (message_id, message_created_at) REFERENCES messages (id, created_at)
);

CREATE FUNCTION message_events_refuse_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'message_events is append-only: % is refused', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER message_events_append_only
  BEFORE UPDATE OR DELETE ON message_events
  FOR EACH ROW EXECUTE FUNCTION message_events_refuse_change();

-- The delivery work of queued messages, one row per message, written in the
-- same transaction as the message (ADR 0002). partition_key is the account
-- id today, so the drain can spread or order work per account; available_at
-- is when the row becomes due: the schedule, or the submission time.
CREATE TABLE outbox (
  message_id          text        NOT NULL,
  message_created_at  timestamptz NOT NULL,
  partition_key       text        NOT NULL CHECK (length(partition_key) BETWEEN 1 AND 128),
  available_at        timestamptz NOT NULL,
  attempts            integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  PRIMARY KEY (message_id, message_created_at),
  FOREIGN KEY (message_id, message_created_at) REFERENCES messages (id, created_at)
);

-- The drain claims the rows that are due, earliest first.
CREATE INDEX outbox_available_at ON outbox (available_at);

-- One row per idempotency key an account used, with the response the first
-- request got, stored in the submission's own transaction (ADR 0005), so a
-- retry is answered byte for byte. fingerprint tells whether a retry carries
-- the same request.
CREATE TABLE idempotency_keys (
  account_id        text        NOT NULL REFERENCES accounts(id),
  key               text        NOT NULL CHECK (length(key) BETWEEN 1 AND 255),
  fingerprint       text        NOT NULL CHECK (length(fingerprint) BETWEEN 1 AND 128),
  response_status   integer     NOT NULL CHECK (response_status BETWEEN 100 AND 599),
  response_headers  jsonb       NOT NULL CHECK (jsonb_typeof(response_headers) = 'object'),
  response_body     text        NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, key)
);

-- Expiring old keys deletes by age.
CREATE INDEX idempotency_keys_created_at ON idempotency_keys (created_at);
