-- The indexes of the tables the hot queries read, reviewed against their plans
-- with 100,000 seeded messages (test/integration/hot-query-plans.test.ts): an
-- index no hot query scans is dropped, unless its comment below says why it
-- stays; an index a hot query needs is added. The test fails on an index of
-- these tables that is neither scanned by a hot query nor commented.

-- Listing a batch's messages (GET /v1/messages?batch_id=...) found no index
-- to use: messages_account_created orders the account's messages but cannot
-- skip to one batch, so the planner read the account's partitions whole. This
-- one leads with the account and the batch and keeps the list's order, so the
-- page and its cursor are a range scan. Partial: most messages are in no
-- batch, and the filter's `batch_id = $n` implies `batch_id IS NOT NULL`.
-- Created on the parent, so every partition, present and future, gets its own.
CREATE INDEX messages_account_batch_created
  ON messages (account_id, batch_id, created_at DESC, id DESC)
  WHERE batch_id IS NOT NULL;

-- No query reads api_keys by account: keys are found by hash and revoked by
-- id, and accounts are never deleted, so the foreign key is never checked from
-- this side. api_keys is small besides: one or two rows per account.
DROP INDEX api_keys_account_id;

-- The indexes that stay although no hot query scans them, each with why.
COMMENT ON INDEX accounts_pkey IS
  'Primary key. Reads an account by id and checks every foreign key to accounts; the API key lookup joins through it once accounts outgrows a few pages (below that, a sequential scan is cheaper).';
COMMENT ON INDEX api_keys_pkey IS
  'Primary key. Revoking a key finds it by id.';
COMMENT ON INDEX opt_outs_pkey IS
  'Primary key. GET and DELETE /v1/opt-outs/{id} find the opt-out by id.';
COMMENT ON INDEX opt_outs_account_channel_created IS
  'Lists an account''s opt-outs page by page in (created_at, id) order, narrowed to a channel (GET /v1/opt-outs), a read outside the submission path.';
COMMENT ON INDEX outbox_pkey IS
  'Primary key: one outbox row per message. The drain, a later phase, removes the rows it delivered by it.';
