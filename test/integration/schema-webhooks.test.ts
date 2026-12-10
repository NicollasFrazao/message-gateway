import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { testPool } from './helpers.js';

const pool = testPool();

afterAll(async () => {
  await pool.end();
});

/** Inserts an account with raw SQL and gives its id. */
async function insertAccount(): Promise<string> {
  const id = `acct-${randomUUID()}`;

  await pool.query(
    "INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, 'Webhooks Ltd', 1, 1)",
    [id],
  );

  return id;
}

/** The columns a test row may set; the rest default to a valid row of a new account. */
interface WebhookColumns {
  id?: string;
  accountId?: string;
  url?: string;
  events?: string[] | null;
  secret?: string;
  previousSecret?: string | null;
  previousSecretExpiresAt?: Date | null;
  version?: number;
}

/** Inserts a webhook with raw SQL. */
async function insertWebhook(columns: WebhookColumns = {}): Promise<void> {
  await pool.query(
    `INSERT INTO webhooks (id, account_id, url, events, secret, previous_secret, previous_secret_expires_at, version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      columns.id ?? `wh-${randomUUID()}`,
      columns.accountId ?? await insertAccount(),
      columns.url ?? 'https://example.com/hooks',
      columns.events === undefined ? null : columns.events,
      columns.secret ?? 'whsec_secret',
      columns.previousSecret ?? null,
      columns.previousSecretExpiresAt ?? null,
      columns.version ?? 1,
    ],
  );
}

describe('webhooks constraints', () => {
  it('accepts a valid row and fills its defaults', async () => {
    const accountId = await insertAccount();

    await pool.query(
      "INSERT INTO webhooks (id, account_id, url, secret) VALUES ($1, $2, 'https://example.com/hooks', 'whsec_secret')",
      [
        `wh-${randomUUID()}`,
        accountId,
      ],
    );

    const { rows: [row] } = await pool.query<{
      events: string[] | null;
      enabled: boolean;
      version: number;
      created_at: Date;
      updated_at: Date;
      deleted_at: Date | null;
    }>(
      'SELECT events, enabled, version, created_at, updated_at, deleted_at FROM webhooks WHERE account_id = $1',
      [accountId],
    );

    expect(row).toMatchObject({
      events: null,
      enabled: true,
      version: 1,
      deleted_at: null,
    });

    expect(row?.created_at).toBeInstanceOf(Date);
    expect(row?.updated_at).toBeInstanceOf(Date);
  });

  it('accepts a previous secret with its expiry', async () => {
    await expect(insertWebhook({
      previousSecret: 'whsec_old',
      previousSecretExpiresAt: new Date('2026-12-11T10:00:00Z'),
      events: ['message.sent'],
      version: 2,
    })).resolves.toBeUndefined();
  });

  it.each([
    [
      'an empty id',
      { id: '' },
      'webhooks_id_check',
    ],
    [
      'an id of 129 characters',
      { id: 'w'.repeat(129) },
      'webhooks_id_check',
    ],
    [
      'an empty url',
      { url: '' },
      'webhooks_url_check',
    ],
    [
      'a url of 2049 characters',
      { url: `https://example.com/${'a'.repeat(2029)}` },
      'webhooks_url_check',
    ],
    [
      'an empty events list',
      { events: [] },
      'webhooks_events_check',
    ],
    [
      'an empty secret',
      { secret: '' },
      'webhooks_secret_check',
    ],
    [
      'a previous secret without its expiry',
      { previousSecret: 'whsec_old' },
      'webhooks_previous_secret_check',
    ],
    [
      'an expiry without a previous secret',
      { previousSecretExpiresAt: new Date('2026-12-11T10:00:00Z') },
      'webhooks_previous_secret_check',
    ],
    [
      'version 0',
      { version: 0 },
      'webhooks_version_check',
    ],
    [
      'an unknown account',
      { accountId: `acct-${randomUUID()}` },
      'webhooks_account_id_fkey',
    ],
  ])('refuses %s', async (
    _case,
    columns,
    constraint,
  ) => {
    await expect(insertWebhook(columns)).rejects.toMatchObject({ constraint });
  });

  it('refuses a second webhook with the same id', async () => {
    const id = `wh-${randomUUID()}`;

    await insertWebhook({ id });

    await expect(insertWebhook({ id })).rejects.toMatchObject({ constraint: 'webhooks_pkey' });
  });

  it('indexes the live webhooks of an account in (created_at, id) order', async () => {
    const { rows: [row] } = await pool.query<{ definition: string }>(
      "SELECT indexdef AS definition FROM pg_indexes WHERE tablename = 'webhooks' AND indexname = 'webhooks_account_created'",
    );

    expect(row?.definition).toMatch(/\(account_id, created_at, id\) WHERE \(deleted_at IS NULL\)$/);
  });
});
