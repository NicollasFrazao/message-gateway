-- The endpoints an account registers to receive the status events of its
-- messages. The CHECKs repeat the rules of src/domain/webhook.ts: the
-- 128-character id limit is IDENTIFIER_MAX_LENGTH, the url is at most
-- WEBHOOK_URL_MAX_LENGTH characters once normalised, events is NULL for every
-- event type or a non-empty list, a previous secret always has its expiry
-- (the 24-hour overlap of a rotation) and version starts at 1.
--
-- Deleted webhooks are kept, marked by deleted_at: deliveries already queued
-- for one may still name it. Every read of the application filters them out.
--
-- The secrets are stored in clear, unlike API keys, which are hashed: the
-- dispatcher must compute an HMAC with them for every delivery, so a hash
-- would be of no use.
--
-- Not partitioned: an account has at most 10 live webhooks, so the table
-- stays small.
CREATE TABLE webhooks (
  id                          text        PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  account_id                  text        NOT NULL REFERENCES accounts(id),
  url                         text        NOT NULL CHECK (length(url) BETWEEN 1 AND 2048),
  -- NULL means every event type, those added later included.
  events                      text[]      NULL,
  enabled                     boolean     NOT NULL DEFAULT true,
  secret                      text        NOT NULL CHECK (length(secret) > 0),
  previous_secret             text        NULL,
  previous_secret_expires_at  timestamptz NULL,
  version                     integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  deleted_at                  timestamptz NULL,
  CONSTRAINT webhooks_previous_secret_check
    CHECK ((previous_secret IS NULL) = (previous_secret_expires_at IS NULL)),
  CONSTRAINT webhooks_events_check
    CHECK (events IS NULL OR cardinality(events) >= 1)
);

-- The live webhooks of an account in (created_at, id) order: the order the
-- list's cursor pages through, the count under the per-account limit and the
-- lookup by account all read it. Partial, as no read wants deleted rows.
CREATE INDEX webhooks_account_created
  ON webhooks (account_id, created_at, id)
  WHERE deleted_at IS NULL;
