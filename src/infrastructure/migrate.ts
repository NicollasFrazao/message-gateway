import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

/** The repository's `migrations/` folder. */
const MIGRATIONS_DIR = fileURLToPath(new URL(
  '../../migrations/',
  import.meta.url,
));

/** Arbitrary constant: the advisory lock that keeps two migrators apart. */
const MIGRATION_LOCK = 7_310_001;

/** `NNN_description.sql`: three digits, an underscore, lower-case words joined by `_`. */
const MIGRATION_NAME = /^\d{3}_[a-z0-9_]+\.sql$/;

/**
 * Applies the `.sql` files in `directory` that have not run yet.
 *
 * @remarks
 * Files run in name order, each in its own transaction, under an advisory lock
 * so two processes starting together do not apply the same file twice. Each
 * applied file is recorded in `schema_migrations`, which `001_init.sql` itself
 * creates: before that file runs, the table's absence means nothing ran yet.
 *
 * @param pool - Where the connection that holds the lock is checked out from.
 * @param directory - The folder with the migration files; the repository's `migrations/` by default.
 *
 * @returns The names of the files this call applied.
 *
 * @throws {@link Error} When a `.sql` file is not named `NNN_description.sql`, or whatever a failing migration throws, after its rollback.
 */
export async function migrate(
  pool: pg.Pool,
  directory = MIGRATIONS_DIR,
): Promise<string[]> {
  const client = await pool.connect();

  try {
    await client.query(
      'SELECT pg_advisory_lock($1)',
      [MIGRATION_LOCK],
    );

    const pending = await pendingMigrations(
      client,
      directory,
    );

    for (const name of pending) {
      await applyMigration(
        client,
        join(
          directory,
          name,
        ),
        name,
      );
    }

    return pending;
  } finally {
    await client.query(
      'SELECT pg_advisory_unlock($1)',
      [MIGRATION_LOCK],
    ).catch(() => undefined);

    client.release();
  }
}

/**
 * Lists the migration files in `directory`, in name order, minus the ones already recorded.
 *
 * @throws {@link Error} When a `.sql` file does not follow `NNN_description.sql`.
 */
async function pendingMigrations(
  client: pg.PoolClient,
  directory: string,
): Promise<string[]> {
  const done = await appliedMigrations(client);
  const files = (await readdir(directory)).filter((name) => name.endsWith('.sql'));
  const misnamed = files.filter((name) => !MIGRATION_NAME.test(name));

  if (misnamed.length > 0) {
    throw new Error(`migration files must be named NNN_description.sql: ${misnamed.join(', ')}`);
  }

  return files
    .filter((name) => !done.has(name))
    .sort((
      left,
      right,
    ) => left.localeCompare(right));
}

async function appliedMigrations(client: pg.PoolClient): Promise<Set<string>> {
  const { rows: [table] } = await client.query<{ exists: boolean }>("SELECT to_regclass('schema_migrations') IS NOT NULL AS exists");

  if (!table?.exists) {
    return new Set();
  }

  const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_migrations');

  return new Set(rows.map((row) => row.name));
}

async function applyMigration(
  client: pg.PoolClient,
  path: string,
  name: string,
): Promise<void> {
  const sql = await readFile(
    path,
    'utf8',
  );

  try {
    await client.query('BEGIN');
    await client.query(sql);

    await client.query(
      'INSERT INTO schema_migrations (name) VALUES ($1)',
      [name],
    );

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');

    throw error;
  }
}
