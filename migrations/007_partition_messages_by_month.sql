-- messages and message_events become partitioned by month, in UTC: messages on
-- created_at, message_events on message_created_at, so a message and its
-- events always live in partitions of the same month and old months can be
-- dropped whole (ADR 0011). Each table gets a DEFAULT partition as the safety
-- net, so an insert never fails for lack of a partition; npm run maintenance
-- creates the months ahead with ensure_monthly_partition.
--
-- The tables are rebuilt rather than altered: PostgreSQL cannot turn a table
-- into a partitioned one in place. The old tables are renamed, with their
-- constraints and indexes, so the new ones take the original names; the rows
-- are copied with explicit column lists, counted, and the old tables dropped.
-- The whole file is one transaction (src/infrastructure/migrate.ts).

-- 1. The old tables step aside, with every constraint and index they own.

ALTER TABLE message_events RENAME TO message_events_unpartitioned;
ALTER TABLE messages RENAME TO messages_unpartitioned;
ALTER INDEX messages_account_created RENAME TO messages_unpartitioned_account_created;

DO $$
DECLARE
  old_constraint record;
BEGIN
  -- Constraint names are unique per schema when PostgreSQL chooses them, so
  -- the old ones must go before the new tables are created with the same
  -- definitions; renaming an index-backed constraint renames its index too.
  FOR old_constraint IN
    SELECT constraint_row.conrelid::regclass AS table_name,
           constraint_row.conname AS name,
           relation.relname AS old_table
      FROM pg_constraint constraint_row
      JOIN pg_class relation ON relation.oid = constraint_row.conrelid
     WHERE constraint_row.conrelid IN ('messages_unpartitioned'::regclass, 'message_events_unpartitioned'::regclass)
  LOOP
    EXECUTE format(
      'ALTER TABLE %s RENAME CONSTRAINT %I TO %I',
      old_constraint.table_name,
      old_constraint.name,
      old_constraint.old_table || substr(old_constraint.name, length(replace(old_constraint.old_table, '_unpartitioned', '')) + 1)
    );
  END LOOP;
END;
$$;

ALTER TRIGGER message_events_append_only ON message_events_unpartitioned
  RENAME TO message_events_unpartitioned_append_only;

-- 2. The partitioned parents, with the columns, CHECKs, keys and foreign keys
-- of 005_messages.sql. The primary keys already hold the partition key.

CREATE TABLE messages (
  id             text        NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  account_id     text        NOT NULL REFERENCES accounts(id),
  -- The batch a message was submitted in. No foreign key: a batch is a label
  -- on its messages, not a row they depend on.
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
) PARTITION BY RANGE (created_at);

-- Listing an account's messages, newest first, in the order a cursor pages
-- through them. Created on the parent, so every partition gets its own.
CREATE INDEX messages_account_created ON messages (account_id, created_at DESC, id DESC);

-- Every status change of a message, in order (ADR 0004), in the month of its
-- message: the foreign key holds message_created_at, so it is the partition key.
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
) PARTITION BY RANGE (message_created_at);

-- Append-only, as before: a row trigger on the parent is cloned onto every
-- partition, the ones created later included.
CREATE TRIGGER message_events_append_only
  BEFORE UPDATE OR DELETE ON message_events
  FOR EACH ROW EXECUTE FUNCTION message_events_refuse_change();

-- 3. The safety net: a row whose month has no partition lands here instead of
-- failing the insert.

CREATE TABLE messages_default PARTITION OF messages DEFAULT;
CREATE TABLE message_events_default PARTITION OF message_events DEFAULT;

-- 4. Creates the partition of `parent` for the UTC month that holds `month`,
-- named <parent>_YYYY_MM, and says what it did:
--   'created'  the partition was created;
--   'exists'   a table with that name exists already, so nothing was done;
--   'blocked'  the default partition holds rows of that month, so the
--              partition cannot be created until they are moved; nothing was
--              done, and the caller reports it instead of failing.
-- A transaction-scoped advisory lock keeps two concurrent calls from both
-- trying to create the same partition.
CREATE FUNCTION ensure_monthly_partition(parent regclass, month date) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  month_start   date := date_trunc('month', month)::date;
  month_end     date := (date_trunc('month', month) + interval '1 month')::date;
  lower_bound   text := to_char(month_start, 'YYYY-MM-DD') || ' 00:00:00+00';
  upper_bound   text := to_char(month_end, 'YYYY-MM-DD') || ' 00:00:00+00';
  parent_schema text;
  parent_name   text;
  partition_name text;
  key_column    text;
  default_part  regclass;
  blocked       boolean;
BEGIN
  SELECT namespace.nspname, relation.relname
    INTO parent_schema, parent_name
    FROM pg_class relation
    JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
   WHERE relation.oid = parent;

  SELECT attribute.attname, partitioned.partdefid::regclass
    INTO key_column, default_part
    FROM pg_partitioned_table partitioned
    JOIN pg_attribute attribute
      ON attribute.attrelid = partitioned.partrelid
     AND attribute.attnum = partitioned.partattrs[0]
   WHERE partitioned.partrelid = parent
     AND partitioned.partstrat = 'r'
     AND partitioned.partnatts = 1;

  IF key_column IS NULL THEN
    RAISE EXCEPTION '% is not partitioned by range on one column', parent
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  partition_name := parent_name || '_' || to_char(month_start, 'YYYY_MM');

  PERFORM pg_advisory_xact_lock(hashtextextended('ensure_monthly_partition:' || parent::oid::text || ':' || partition_name, 0));

  IF to_regclass(format('%I.%I', parent_schema, partition_name)) IS NOT NULL THEN
    RETURN 'exists';
  END IF;

  IF default_part IS NOT NULL THEN
    EXECUTE format(
      'SELECT EXISTS (SELECT 1 FROM %s WHERE %I >= %L::timestamptz AND %I < %L::timestamptz)',
      default_part,
      key_column,
      lower_bound,
      key_column,
      upper_bound
    ) INTO blocked;

    IF blocked THEN
      RAISE WARNING 'partition %.% not created: % holds rows of that month', parent_schema, partition_name, default_part;

      RETURN 'blocked';
    END IF;
  END IF;

  EXECUTE format(
    'CREATE TABLE %I.%I PARTITION OF %I.%I FOR VALUES FROM (%L) TO (%L)',
    parent_schema,
    partition_name,
    parent_schema,
    parent_name,
    lower_bound,
    upper_bound
  );

  RETURN 'created';
END;
$$;

-- 5. A partition per month from the oldest month with rows through the current
-- month and the three after it, in UTC, before any row is copied, so the copy
-- fills the monthly partitions and leaves the default ones empty.
DO $$
DECLARE
  current_month date := date_trunc('month', now() AT TIME ZONE 'UTC')::date;
  oldest_month  date;
  month         date;
BEGIN
  SELECT date_trunc('month', min(created_at) AT TIME ZONE 'UTC')::date
    INTO oldest_month
    FROM messages_unpartitioned;

  month := LEAST(COALESCE(oldest_month, current_month), current_month);

  WHILE month <= current_month + interval '3 months' LOOP
    PERFORM ensure_monthly_partition('messages', month);
    PERFORM ensure_monthly_partition('message_events', month);

    month := (month + interval '1 month')::date;
  END LOOP;
END;
$$;

-- 6. The copy, with explicit column lists, so it does not depend on column
-- order. Messages first: the events reference them.

INSERT INTO messages (id, account_id, batch_id, channel, recipient, content, metadata, status, attempts, last_provider, scheduled_at, created_at)
SELECT id, account_id, batch_id, channel, recipient, content, metadata, status, attempts, last_provider, scheduled_at, created_at
  FROM messages_unpartitioned;

INSERT INTO message_events (message_id, message_created_at, seq, type, at, attempt, provider, reason)
SELECT message_id, message_created_at, seq, type, at, attempt, provider, reason
  FROM message_events_unpartitioned;

-- 7. Nothing is dropped unless every row arrived.
DO $$
DECLARE
  old_count bigint;
  new_count bigint;
BEGIN
  SELECT count(*) INTO old_count FROM messages_unpartitioned;
  SELECT count(*) INTO new_count FROM messages;

  IF old_count <> new_count THEN
    RAISE EXCEPTION 'messages: % rows before, % after the copy', old_count, new_count;
  END IF;

  SELECT count(*) INTO old_count FROM message_events_unpartitioned;
  SELECT count(*) INTO new_count FROM message_events;

  IF old_count <> new_count THEN
    RAISE EXCEPTION 'message_events: % rows before, % after the copy', old_count, new_count;
  END IF;
END;
$$;

-- 8. The outbox let go of the old messages table, which is dropped with its
-- events, and points at the partitioned one under the same constraint name.

ALTER TABLE outbox DROP CONSTRAINT outbox_message_id_message_created_at_fkey;

DROP TABLE message_events_unpartitioned;
DROP TABLE messages_unpartitioned;

ALTER TABLE outbox
  ADD CONSTRAINT outbox_message_id_message_created_at_fkey
  FOREIGN KEY (message_id, message_created_at) REFERENCES messages (id, created_at);
