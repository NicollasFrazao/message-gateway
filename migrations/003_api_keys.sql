-- The keys accounts authenticate with. Only the SHA-256 of a key is stored
-- (32 bytes, unique, so a lookup by hash finds one key at most), plus its
-- first characters for display; the key itself is shown once, at creation.
CREATE TABLE api_keys (
  id          text        PRIMARY KEY,
  account_id  text        NOT NULL REFERENCES accounts(id),
  key_hash    bytea       NOT NULL UNIQUE CHECK (length(key_hash) = 32),
  key_prefix  text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);

-- The foreign key is not indexed by PostgreSQL on its own; listing an
-- account's keys and checking the reference on delete both need it.
CREATE INDEX api_keys_account_id ON api_keys (account_id);
