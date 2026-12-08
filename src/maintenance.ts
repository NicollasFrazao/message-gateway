// Entry point of `npm run maintenance`: creates the monthly partitions of the
// current UTC month and the three after it in the database in DATABASE_URL.
// Safe to run any number of times, as from a daily cron job. A blocked month
// is reported on stderr but does not fail the run (ADR 0011).
import { runMaintenance } from './application/maintenance.js';
import { loadConfig } from './config.js';
import { createPool } from './infrastructure/database.js';
import { PostgresDatabaseMaintenance } from './infrastructure/postgres-database-maintenance.js';
import { systemClock } from './infrastructure/system-clock.js';

const pool = createPool(
  loadConfig().databaseUrl,
  1,
);

try {
  const report = await runMaintenance({
    maintenance: new PostgresDatabaseMaintenance(pool),
    clock: systemClock,
  });

  for (const outcome of report.partitions) {
    console.log(`${outcome.table} ${outcome.month}: ${outcome.status}`);
  }

  for (const outcome of report.blocked) {
    console.warn(`blocked: ${outcome.table} ${outcome.month} has rows in its default partition; move them, then run again`);
  }
} finally {
  await pool.end();
}
