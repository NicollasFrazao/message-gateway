-- opt_outs stays unpartitioned (ADR 0011): it is state, one row per recipient
-- and channel that lives until it is deleted, not a log that ages out by
-- month, and its unique key on (account_id, channel, recipient) could not hold
-- across partitions of created_at. created_at no longer needs to be in the
-- primary key that 004_opt_outs.sql put it in, so the key goes back to (id).
-- The unique key on (account_id, channel, recipient) is untouched.

ALTER TABLE opt_outs DROP CONSTRAINT opt_outs_pkey;

ALTER TABLE opt_outs ADD CONSTRAINT opt_outs_pkey PRIMARY KEY (id);
