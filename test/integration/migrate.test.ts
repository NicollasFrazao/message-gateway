import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { migrate } from '../../src/infrastructure/migrate.js';
import { testPool, withScratchDatabase } from './helpers.js';

const admin = testPool();
const directories: string[] = [];

/** A migrations folder holding `files` (name to SQL), removed after the test. */
function migrationsFolder(files: Record<string, string>): string {
  const directory = mkdtempSync(join(
    tmpdir(),
    'migrations-',
  ));

  directories.push(directory);

  for (const [
    name,
    sql,
  ] of Object.entries(files)) {
    writeFileSync(
      join(
        directory,
        name,
      ),
      sql,
    );
  }

  return directory;
}

/** The files in the repository's migrations/ folder, in the order they apply. */
const REPOSITORY_MIGRATIONS = [
  '001_init.sql',
  '002_accounts.sql',
  '003_api_keys.sql',
  '004_opt_outs.sql',
  '005_messages.sql',
  '006_message_batches.sql',
  '007_partition_messages_by_month.sql',
  '008_opt_outs_primary_key.sql',
  '009_hot_query_indexes.sql',
  '010_outbox_claims.sql',
  '011_message_provider_message_id.sql',
  '012_messages_provider_message_index.sql',
  '013_webhooks.sql',
  '014_message_webhook_ids.sql',
  '015_webhook_deliveries.sql',
  '016_message_expires_at.sql',
  '017_webhook_delivery_attempts.sql',
  '018_webhook_delivery_manual_attempts.sql',
  '019_provider_idempotency_keys.sql',
  '020_webhook_deliveries_delivered_index.sql',
];

const INIT = 'CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());';

/** The names recorded in `schema_migrations`, in the order they were applied. */
async function recorded(pool: pg.Pool): Promise<string[]> {
  const { rows } = await pool.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY applied_at, name');

  return rows.map((row) => row.name);
}

/** Whether `table` exists in the database `pool` points at. */
async function tableExists(
  pool: pg.Pool,
  table: string,
): Promise<boolean> {
  const { rows } = await pool.query<{ exists: boolean }>(
    'SELECT to_regclass($1) IS NOT NULL AS exists',
    [table],
  );

  return rows[0]?.exists ?? false;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(
      directory,
      {
        recursive: true,
        force: true,
      },
    );
  }
});

afterAll(async () => {
  await admin.end();
});

describe('migrate', () => {
  it('builds the schema on an empty database, starting with the table it records into', async () => {
    await withScratchDatabase(
      admin,
      async (pool) => {
        expect(await tableExists(
          pool,
          'schema_migrations',
        )).toBe(false);

        expect(await migrate(pool)).toEqual(REPOSITORY_MIGRATIONS);
        expect(await recorded(pool)).toEqual(REPOSITORY_MIGRATIONS);
      },
    );
  });

  it('recorded every file on the test database and applies nothing twice', async () => {
    expect(await recorded(admin)).toEqual(REPOSITORY_MIGRATIONS);
    expect(await migrate(admin)).toEqual([]);
  });

  it('is safe to run from several processes at once', async () => {
    await withScratchDatabase(
      admin,
      async (pool) => {
        const results = await Promise.all([
          migrate(pool),
          migrate(pool),
          migrate(pool),
        ]);

        expect(results.flat()).toEqual(REPOSITORY_MIGRATIONS);
        expect(await recorded(pool)).toEqual(REPOSITORY_MIGRATIONS);
      },
    );
  });

  it('applies the files in name order and only the new ones on the next run', async () => {
    const directory = migrationsFolder({
      '001_init.sql': INIT,
      '010_add_index.sql': 'CREATE INDEX messages_body ON messages (body);',
      '002_create_messages.sql': 'CREATE TABLE messages (id int PRIMARY KEY, body text);',
      'README.md': 'not a migration',
    });

    await withScratchDatabase(
      admin,
      async (pool) => {
        expect(await migrate(
          pool,
          directory,
        )).toEqual([
          '001_init.sql',
          '002_create_messages.sql',
          '010_add_index.sql',
        ]);

        writeFileSync(
          join(
            directory,
            '011_add_column.sql',
          ),
          'ALTER TABLE messages ADD COLUMN channel text;',
        );

        expect(await migrate(
          pool,
          directory,
        )).toEqual(['011_add_column.sql']);
      },
    );
  });

  it('rolls a failing file back whole, records nothing for it, and keeps the files before it', async () => {
    const directory = migrationsFolder({
      '001_init.sql': INIT,
      '002_half_broken.sql': 'CREATE TABLE half (id int); SELECT * FROM no_such_table;',
    });

    await withScratchDatabase(
      admin,
      async (pool) => {
        await expect(migrate(
          pool,
          directory,
        )).rejects.toThrow(/no_such_table/);

        expect(await recorded(pool)).toEqual(['001_init.sql']);

        expect(await tableExists(
          pool,
          'half',
        )).toBe(false);
      },
    );
  });

  it('refuses a .sql file not named NNN_description.sql, before applying anything', async () => {
    const directory = migrationsFolder({
      '001_init.sql': INIT,
      'add-users.sql': 'CREATE TABLE users (id int);',
    });

    await withScratchDatabase(
      admin,
      async (pool) => {
        await expect(migrate(
          pool,
          directory,
        )).rejects.toThrow('migration files must be named NNN_description.sql: add-users.sql');

        expect(await tableExists(
          pool,
          'schema_migrations',
        )).toBe(false);
      },
    );
  });
});
