import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { testPool } from './helpers.js';

const pool = testPool();

const CREATED_AT = new Date('2026-12-07T10:00:00Z');

afterAll(async () => {
  await pool.end();
});

/** The constraint `insert` was refused by, or `undefined` when it succeeded or failed otherwise. */
async function violatedConstraint(insert: Promise<unknown>): Promise<string | undefined> {
  try {
    await insert;
  } catch (error) {
    if (error instanceof pg.DatabaseError) {
      return error.constraint;
    }
  }

  return undefined;
}

/** Inserts an account with raw SQL and gives its id. */
async function insertAccount(): Promise<string> {
  const id = `acct-${randomUUID()}`;

  await pool.query(
    "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Messages Ltd', 1, 1)",
    [id],
  );

  return id;
}

/** The columns of a `messages` row a test may set. */
interface MessageColumns {
  id?: string;
  accountId?: string;
  batchId?: string | null;
  channel?: string;
  recipient?: string;
  content?: string;
  metadata?: string;
  status?: string;
  attempts?: number;
  providerMessageId?: string | null;
  webhookIds?: string[] | null;
  createdAt?: Date;
}

/** Inserts a message with raw SQL; the columns default to a valid queued SMS of a new account. Gives its id. */
async function insertMessage(columns: MessageColumns = {}): Promise<string> {
  const id = columns.id ?? `msg-${randomUUID()}`;

  await pool.query(
    `INSERT INTO messages (id, account_id, batch_id, channel, recipient, content, metadata, status, attempts, created_at, provider_message_id, webhook_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      id,
      columns.accountId ?? await insertAccount(),
      columns.batchId ?? null,
      columns.channel ?? 'sms',
      columns.recipient ?? '+5511987654321',
      columns.content ?? '{"text":"Hi"}',
      columns.metadata ?? '{}',
      columns.status ?? 'queued',
      columns.attempts ?? 0,
      columns.createdAt ?? CREATED_AT,
      columns.providerMessageId ?? null,
      columns.webhookIds ?? null,
    ],
  );

  return id;
}

/** The columns of a `message_events` row a test may set. */
interface EventColumns {
  messageId?: string;
  messageCreatedAt?: Date;
  seq?: number;
  type?: string;
  attempt?: number | null;
}

/** Inserts an event with raw SQL; the columns default to the first event of a new message. */
async function insertEvent(columns: EventColumns = {}): Promise<void> {
  await pool.query(
    `INSERT INTO message_events (message_id, message_created_at, seq, type, at, attempt)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      columns.messageId ?? await insertMessage(),
      columns.messageCreatedAt ?? CREATED_AT,
      columns.seq ?? 1,
      columns.type ?? 'accepted',
      CREATED_AT,
      columns.attempt ?? null,
    ],
  );
}

/** The columns of an `outbox` row a test may set. */
interface OutboxColumns {
  messageId?: string;
  messageCreatedAt?: Date;
  partitionKey?: string;
  attempts?: number;
  lockedUntil?: Date | null;
  claimToken?: string | null;
}

/** Inserts an outbox row with raw SQL; the columns default to the unclaimed work of a new message. */
async function insertOutbox(columns: OutboxColumns = {}): Promise<void> {
  await pool.query(
    `INSERT INTO outbox (message_id, message_created_at, partition_key, available_at, attempts, locked_until, claim_token)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      columns.messageId ?? await insertMessage(),
      columns.messageCreatedAt ?? CREATED_AT,
      columns.partitionKey ?? 'acct-1',
      CREATED_AT,
      columns.attempts ?? 0,
      columns.lockedUntil ?? null,
      columns.claimToken ?? null,
    ],
  );
}

/** The columns of an `idempotency_keys` row a test may set. */
interface KeyColumns {
  accountId?: string;
  key?: string;
  fingerprint?: string;
  responseStatus?: number;
  responseHeaders?: string;
}

/** Inserts an idempotency key with raw SQL; the columns default to a valid key of a new account. */
async function insertKey(columns: KeyColumns = {}): Promise<void> {
  await pool.query(
    `INSERT INTO idempotency_keys (account_id, key, fingerprint, response_status, response_headers, response_body)
     VALUES ($1, $2, $3, $4, $5, '{}')`,
    [
      columns.accountId ?? await insertAccount(),
      columns.key ?? `key-${randomUUID()}`,
      columns.fingerprint ?? '0123456789abcdef0123456789abcdef',
      columns.responseStatus ?? 201,
      columns.responseHeaders ?? '{"location":"/v1/messages/msg-1"}',
    ],
  );
}

describe('messages constraints', () => {
  it('accepts a valid row, any batch id without a batch, and fills the defaults', async () => {
    const accountId = await insertAccount();
    const id = `msg-${randomUUID()}`;

    await pool.query(
      `INSERT INTO messages (id, account_id, batch_id, channel, recipient, content, status)
       VALUES ($1, $2, 'batch-that-does-not-exist', 'email', 'jane@example.com', '{"subject":"Hi","text":"Hi","html":null}', 'rejected')`,
      [
        id,
        accountId,
      ],
    );

    const { rows } = await pool.query<{
      metadata: object;
      attempts: number;
      created_at: Date;
    }>(
      'SELECT metadata, attempts, created_at FROM messages WHERE id = $1',
      [id],
    );

    expect(rows[0]).toMatchObject({
      metadata: {},
      attempts: 0,
    });

    expect(rows[0]?.created_at).toBeInstanceOf(Date);
  });

  it.each([
    [
      'an empty id',
      { id: '' },
      'messages_id_check',
    ],
    [
      'an id of 129 characters',
      { id: 'm'.repeat(129) },
      'messages_id_check',
    ],
    [
      'an unknown account',
      { accountId: `acct-${randomUUID()}` },
      'messages_account_id_fkey',
    ],
    [
      'an empty batch id',
      { batchId: '' },
      'messages_batch_id_check',
    ],
    [
      'a batch id of 129 characters',
      { batchId: 'b'.repeat(129) },
      'messages_batch_id_check',
    ],
    [
      'an unknown channel',
      { channel: 'fax' },
      'messages_channel_check',
    ],
    [
      'an empty recipient',
      { recipient: '' },
      'messages_recipient_check',
    ],
    [
      'a recipient with surrounding whitespace',
      { recipient: ' +5511987654321' },
      'messages_recipient_check',
    ],
    [
      'a recipient of 4097 characters',
      { recipient: 't'.repeat(4097) },
      'messages_recipient_check',
    ],
    [
      'content that is not an object',
      { content: '["Hi"]' },
      'messages_content_check',
    ],
    [
      'metadata that is not an object',
      { metadata: '"tag"' },
      'messages_metadata_check',
    ],
    [
      'an unknown status',
      { status: 'lost' },
      'messages_status_check',
    ],
    [
      'negative attempts',
      { attempts: -1 },
      'messages_attempts_check',
    ],
    [
      'an empty provider message id',
      { providerMessageId: '' },
      'messages_provider_message_id_length',
    ],
    [
      'a provider message id of 257 characters',
      { providerMessageId: 'p'.repeat(257) },
      'messages_provider_message_id_length',
    ],
  ])('refuses %s', async (
    _case,
    columns: MessageColumns,
    constraint,
  ) => {
    await expect(insertMessage(columns)).rejects.toMatchObject({ constraint });
  });

  it('has a nullable provider_message_id that takes 1 to 256 characters', async () => {
    const { rows: [column] } = await pool.query<{
      data_type: string;
      is_nullable: string;
    }>(
      "SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name = 'messages' AND column_name = 'provider_message_id'",
    );

    expect(column).toEqual({
      data_type: 'text',
      is_nullable: 'YES',
    });

    await expect(insertMessage({ providerMessageId: null })).resolves.toEqual(expect.any(String));
    await expect(insertMessage({ providerMessageId: 'p' })).resolves.toEqual(expect.any(String));

    await expect(insertMessage({
      status: 'sent',
      providerMessageId: 'p'.repeat(256),
    })).resolves.toEqual(expect.any(String));
  });

  it('has a nullable, commented expires_at timestamptz on the parent and every monthly partition', async () => {
    const { rows: [column] } = await pool.query<{
      data_type: string;
      is_nullable: string;
      comment: string | null;
    }>(
      `SELECT data_type, is_nullable, col_description('messages'::regclass, ordinal_position::integer) AS comment
         FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'messages' AND column_name = 'expires_at'`,
    );

    expect(column).toMatchObject({
      data_type: 'timestamp with time zone',
      is_nullable: 'YES',
    });

    expect(column?.comment).toContain('stops being worth sending');

    const { rows: partitions } = await pool.query<{ has_column: boolean }>(
      `SELECT EXISTS (
                SELECT 1 FROM pg_attribute
                 WHERE attrelid = inherits.inhrelid AND attname = 'expires_at' AND NOT attisdropped
              ) AS has_column
         FROM pg_inherits inherits
        WHERE inherits.inhparent = 'messages'::regclass`,
    );

    expect(partitions.length).toBeGreaterThan(0);
    expect(partitions.every((partition) => partition.has_column)).toBe(true);

    const id = await insertMessage();

    const { rows: [stored] } = await pool.query<{ expires_at: Date | null }>(
      'SELECT expires_at FROM messages WHERE id = $1',
      [id],
    );

    expect(stored?.expires_at).toBeNull();
  });

  it('has a nullable webhook_ids text[] that holds 1 to 10 ids', async () => {
    const { rows: [column] } = await pool.query<{
      data_type: string;
      udt_name: string;
      is_nullable: string;
    }>(
      "SELECT data_type, udt_name, is_nullable FROM information_schema.columns WHERE table_name = 'messages' AND column_name = 'webhook_ids'",
    );

    expect(column).toEqual({
      data_type: 'ARRAY',
      udt_name: '_text',
      is_nullable: 'YES',
    });

    const tenIds = Array.from(
      { length: 10 },
      (
        _item,
        index,
      ) => `wh_${index}`,
    );

    await expect(insertMessage({ webhookIds: null })).resolves.toEqual(expect.any(String));
    await expect(insertMessage({ webhookIds: ['wh_1'] })).resolves.toEqual(expect.any(String));
    await expect(insertMessage({ webhookIds: tenIds })).resolves.toEqual(expect.any(String));

    await expect(violatedConstraint(insertMessage({ webhookIds: [] }))).resolves.toBe('messages_webhook_ids_cardinality');

    await expect(violatedConstraint(insertMessage({
      webhookIds: [
        ...tenIds,
        'wh_10',
      ],
    }))).resolves.toBe('messages_webhook_ids_cardinality');
  });

  it.each([
    'accepted',
    'queued',
    'sending',
    'sent',
    'delivered',
    'failed',
    'rejected',
  ])('accepts the status %s', async (status) => {
    await expect(insertMessage({ status })).resolves.toEqual(expect.any(String));
  });

  it('keys rows by (id, created_at) and indexes (account_id, created_at DESC, id DESC)', async () => {
    const id = await insertMessage();

    // Since 007 the key is enforced by the index of the month's partition (or the default one).
    expect(await violatedConstraint(insertMessage({ id }))).toMatch(/^messages_(\d{4}_\d{2}|default)_pkey$/);

    await expect(insertMessage({
      id,
      createdAt: new Date('2026-12-07T10:00:01Z'),
    })).resolves.toBe(id);

    const { rows } = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'messages' AND indexname = 'messages_account_created'",
    );

    expect(rows[0]?.indexdef).toContain('(account_id, created_at DESC, id DESC)');

    const { rows: [batchIndex] } = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'messages' AND indexname = 'messages_account_batch_created'",
    );

    expect(batchIndex?.indexdef).toContain('(account_id, batch_id, created_at DESC, id DESC) WHERE (batch_id IS NOT NULL)');
  });
});

describe('message_events constraints', () => {
  it.each([
    [
      'an unknown message',
      { messageId: `msg-${randomUUID()}` },
      'message_events_message_id_message_created_at_fkey',
    ],
    [
      'the right id with another creation time',
      { messageCreatedAt: new Date('2026-12-07T09:00:00Z') },
      'message_events_message_id_message_created_at_fkey',
    ],
    [
      'a sequence number of 0',
      { seq: 0 },
      'message_events_seq_check',
    ],
    [
      'an unknown type',
      { type: 'lost' },
      'message_events_type_check',
    ],
    [
      'an attempt of 0',
      { attempt: 0 },
      'message_events_attempt_check',
    ],
  ])('refuses %s', async (
    _case,
    columns: EventColumns,
    constraint,
  ) => {
    await expect(insertEvent(columns)).rejects.toMatchObject({ constraint });
  });

  it('refuses a second event with the same sequence number', async () => {
    const messageId = await insertMessage();

    await insertEvent({ messageId });

    expect(await violatedConstraint(insertEvent({ messageId }))).toMatch(/^message_events_(\d{4}_\d{2}|default)_pkey$/);
  });

  it('is append-only: UPDATE and DELETE are refused, and the event stays', async () => {
    const messageId = await insertMessage();

    await insertEvent({ messageId });

    await expect(pool.query(
      "UPDATE message_events SET reason = 'rewritten' WHERE message_id = $1",
      [messageId],
    )).rejects.toMatchObject({
      code: '23001',
      message: 'message_events is append-only: UPDATE is refused',
    });

    await expect(pool.query(
      'DELETE FROM message_events WHERE message_id = $1',
      [messageId],
    )).rejects.toMatchObject({
      code: '23001',
      message: 'message_events is append-only: DELETE is refused',
    });

    const { rows } = await pool.query<{ reason: string | null }>(
      'SELECT reason FROM message_events WHERE message_id = $1',
      [messageId],
    );

    expect(rows).toEqual([{ reason: null }]);
  });
});

describe('outbox constraints', () => {
  it.each([
    [
      'an unknown message',
      { messageId: `msg-${randomUUID()}` },
      'outbox_message_id_message_created_at_fkey',
    ],
    [
      'an empty partition key',
      { partitionKey: '' },
      'outbox_partition_key_check',
    ],
    [
      'a partition key of 129 characters',
      { partitionKey: 'p'.repeat(129) },
      'outbox_partition_key_check',
    ],
    [
      'negative attempts',
      { attempts: -1 },
      'outbox_attempts_check',
    ],
    [
      'a lease without a claim token',
      { lockedUntil: CREATED_AT },
      'outbox_claim_complete',
    ],
    [
      'a claim token without a lease',
      { claimToken: randomUUID() },
      'outbox_claim_complete',
    ],
  ])('refuses %s', async (
    _case,
    columns: OutboxColumns,
    constraint,
  ) => {
    await expect(insertOutbox(columns)).rejects.toMatchObject({ constraint });
  });

  it('refuses a second row for one message and indexes available_at', async () => {
    const messageId = await insertMessage();

    await insertOutbox({ messageId });

    await expect(insertOutbox({ messageId })).rejects.toMatchObject({ constraint: 'outbox_pkey' });

    const { rows } = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'outbox' AND indexname = 'outbox_available_at'",
    );

    expect(rows[0]?.indexdef).toContain('(available_at)');
  });

  it('accepts a claimed row, with both its lease and its claim token', async () => {
    await expect(insertOutbox({
      lockedUntil: CREATED_AT,
      claimToken: randomUUID(),
    })).resolves.toBeUndefined();
  });
});

describe('idempotency_keys constraints', () => {
  it('accepts a key of 255 characters', async () => {
    await expect(insertKey({ key: 'k'.repeat(255) })).resolves.toBeUndefined();
  });

  it.each([
    [
      'an unknown account',
      { accountId: `acct-${randomUUID()}` },
      'idempotency_keys_account_id_fkey',
    ],
    [
      'an empty key',
      { key: '' },
      'idempotency_keys_key_check',
    ],
    [
      'a key of 256 characters',
      { key: 'k'.repeat(256) },
      'idempotency_keys_key_check',
    ],
    [
      'an empty fingerprint',
      { fingerprint: '' },
      'idempotency_keys_fingerprint_check',
    ],
    [
      'a fingerprint of 129 characters',
      { fingerprint: 'f'.repeat(129) },
      'idempotency_keys_fingerprint_check',
    ],
    [
      'a status of 99',
      { responseStatus: 99 },
      'idempotency_keys_response_status_check',
    ],
    [
      'a status of 600',
      { responseStatus: 600 },
      'idempotency_keys_response_status_check',
    ],
    [
      'headers that are not an object',
      { responseHeaders: '["location"]' },
      'idempotency_keys_response_headers_check',
    ],
  ])('refuses %s', async (
    _case,
    columns: KeyColumns,
    constraint,
  ) => {
    await expect(insertKey(columns)).rejects.toMatchObject({ constraint });
  });

  it('refuses a key twice in one account, accepts it in another, and indexes created_at', async () => {
    const accountId = await insertAccount();

    await insertKey({
      accountId,
      key: 'shared',
    });

    await expect(insertKey({
      accountId,
      key: 'shared',
    })).rejects.toMatchObject({ constraint: 'idempotency_keys_pkey' });

    await expect(insertKey({ key: 'shared' })).resolves.toBeUndefined();

    const { rows } = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'idempotency_keys' AND indexname = 'idempotency_keys_created_at'",
    );

    expect(rows[0]?.indexdef).toContain('(created_at)');
  });
});
