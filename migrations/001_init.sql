-- The migration ledger. src/infrastructure/migrate.ts records every applied
-- file here, in the same transaction as the file itself; this file is the
-- first one, so it creates the table it is recorded in. The schema proper
-- starts in 002.
CREATE TABLE schema_migrations (
  name        text        PRIMARY KEY,
  applied_at  timestamptz NOT NULL DEFAULT now()
);
