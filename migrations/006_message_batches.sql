-- Message batches: many messages submitted in one request, each with its own
-- outcome, written by submitBatch in the submission transaction. The CHECKs
-- repeat the rules of src/domain/message-batch.ts: 1 to 1000 items
-- (BATCH_MAX_ITEMS), and one outcome per item, so the four counts add up to
-- item_count and results holds item_count entries.
--
-- message_batches is a large table: created_at is part of the primary key, so
-- it can be partitioned by it later (#10) without changing the key.

CREATE TABLE message_batches (
  id              text        NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  account_id      text        NOT NULL REFERENCES accounts(id),
  item_count      integer     NOT NULL CHECK (item_count BETWEEN 1 AND 1000),
  accepted_count  integer     NOT NULL CHECK (accepted_count >= 0),
  replayed_count  integer     NOT NULL CHECK (replayed_count >= 0),
  rejected_count  integer     NOT NULL CHECK (rejected_count >= 0),
  invalid_count   integer     NOT NULL CHECK (invalid_count >= 0),
  -- One result per item, in the order of the request.
  results         jsonb       NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at),
  CONSTRAINT message_batches_counts_sum
    CHECK (accepted_count + replayed_count + rejected_count + invalid_count = item_count),
  -- An array of item_count entries; the CASE keeps jsonb_array_length from
  -- raising on a value that is not an array, which then fails the CHECK.
  CONSTRAINT message_batches_one_result_per_item
    CHECK (CASE WHEN jsonb_typeof(results) = 'array' THEN jsonb_array_length(results) = item_count ELSE false END)
);

-- Listing an account's batches in creation order.
CREATE INDEX message_batches_account_created ON message_batches (account_id, created_at, id);

-- An idempotency key belongs to a namespace: a single message ('message', the
-- keys of 005, which batch items share) or a whole batch ('batch'). The same
-- key may be used once in each, so a batch key never replays a message.
ALTER TABLE idempotency_keys
  ADD COLUMN namespace text NOT NULL DEFAULT 'message' CHECK (namespace IN ('message', 'batch'));

ALTER TABLE idempotency_keys DROP CONSTRAINT idempotency_keys_pkey;

ALTER TABLE idempotency_keys ADD PRIMARY KEY (account_id, namespace, key);

-- The id of what the first request created under the key: the message, or the
-- batch. A batch item that replays a message key reports that message's id.
-- NULL for the keys stored before this column existed.
ALTER TABLE idempotency_keys
  ADD COLUMN resource_id text NULL CHECK (resource_id IS NULL OR length(resource_id) BETWEEN 1 AND 128);
