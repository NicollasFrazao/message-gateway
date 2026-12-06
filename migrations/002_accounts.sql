-- The clients that submit messages. The CHECKs repeat the rules of
-- src/domain/account.ts; the 128-character id limit is IDENTIFIER_MAX_LENGTH.
-- A small table, so it keeps a plain primary key and is never partitioned.
CREATE TABLE accounts (
  id                 text        PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  name               text        NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  rate_limit_per_sec integer     NOT NULL CHECK (rate_limit_per_sec > 0),
  burst              integer     NOT NULL CHECK (burst >= rate_limit_per_sec),
  created_at         timestamptz NOT NULL DEFAULT now()
);
