// Entry point of `npm run maintenance`: creates the monthly partitions of the
// current UTC month and the three after it, drops the ones older than
// MESSAGE_RETENTION_MONTHS, expires idempotency keys older than 24 hours, and
// deletes webhook deliveries delivered more than 30 days ago, with their
// attempts, in the database in DATABASE_URL. Safe to run any number of times, as from a
// daily cron job, and next to running workers: it takes the same lock they do,
// and skips when one of them holds it. A month left alone is reported on stderr
// but does not fail the run (ADR 0011).
import { maintenanceWarnings, runMaintenance } from './application/maintenance.js';
import { loadConfig } from './config.js';
import { createPool } from './infrastructure/database.js';
import { PostgresDatabaseMaintenance } from './infrastructure/postgres-database-maintenance.js';
import { systemClock } from './infrastructure/system-clock.js';

// The smallest pool that works: one connection holds the maintenance lock in
// an open transaction while the other does the work, so one would wait for
// itself. The lock is transaction-scoped, so DATABASE_URL may be PgBouncer in
// transaction mode.
const POOL_SIZE = 2;

const config = loadConfig();

const pool = createPool(
  config.databaseUrl,
  POOL_SIZE,
);

try {
  const outcome = await runMaintenance({
    maintenance: new PostgresDatabaseMaintenance(pool),
    clock: systemClock,
    retentionMonths: config.messageRetentionMonths,
  });

  if (outcome.status === 'busy') {
    console.log('skipped: another instance is running maintenance');
  } else {
    for (const partition of outcome.partitions) {
      console.log(`${partition.table} ${partition.month}: ${partition.status}`);
    }

    for (const partition of outcome.retention) {
      const result = partition.status === 'dropped' ? 'dropped' : `kept (${partition.status})`;

      console.log(`${partition.table} ${partition.month}: ${result}`);
    }

    console.log(`idempotency keys expired: ${String(outcome.idempotencyKeys.deleted)} in ${String(outcome.idempotencyKeys.batches)} batches`);
    console.log(`delivered webhook deliveries deleted: ${String(outcome.webhookDeliveries.deleted)} in ${String(outcome.webhookDeliveries.batches)} batches`);
  }

  for (const warning of maintenanceWarnings(outcome)) {
    console.warn(warning);
  }
} finally {
  await pool.end();
}
