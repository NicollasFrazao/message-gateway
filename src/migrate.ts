// Entry point of `npm run migrate`: applies the pending files in migrations/
// to the database in DATABASE_URL.
import { loadConfig } from './config.js';
import { createPool } from './infrastructure/database.js';
import { migrate } from './infrastructure/migrate.js';

const pool = createPool(
  loadConfig().databaseUrl,
  1,
);

try {
  const applied = await migrate(pool);

  console.log(applied.length > 0 ? `applied: ${applied.join(', ')}` : 'database is up to date');
} finally {
  await pool.end();
}
