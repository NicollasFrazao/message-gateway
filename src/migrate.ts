// Entry point of `npm run migrate`: applies the pending files in migrations/
// to the database in MIGRATION_DATABASE_URL (DATABASE_URL when unset). It
// connects to PostgreSQL directly, never through PgBouncer in transaction mode:
// the runner holds a session advisory lock across many transactions.
import { loadConfig } from './config.js';
import { createPool } from './infrastructure/database.js';
import { migrate } from './infrastructure/migrate.js';

// One connection: it holds the lock and applies every file.
const POOL_SIZE = 1;

const pool = createPool(
  loadConfig().migrationDatabaseUrl,
  POOL_SIZE,
);

try {
  const applied = await migrate(pool);

  console.log(applied.length > 0 ? `applied: ${applied.join(', ')}` : 'database is up to date');
} finally {
  await pool.end();
}
