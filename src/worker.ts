// Composition root of the worker process. Draining the outbox arrives in a
// later phase; until then the worker builds the simulated providers of the
// configuration, checks the database at startup and on an
// interval, runs maintenance (partitions ahead, retention, idempotency key
// expiry) at startup and every hour, one instance at a time across the fleet,
// and stops cleanly on SIGINT or SIGTERM.
import { maintenanceWarnings, runMaintenance } from './application/maintenance.js';
import { loadConfig } from './config.js';
import { createPool, pingDatabase } from './infrastructure/database.js';
import { PostgresDatabaseMaintenance } from './infrastructure/postgres-database-maintenance.js';
import { SimulatedProvider } from './infrastructure/providers/simulated-provider.js';
import { systemClock } from './infrastructure/system-clock.js';
import { systemTimer } from './infrastructure/system-timer.js';

const HEARTBEAT_INTERVAL_MS = 30_000;

// Hourly: the work is idempotent and cheap when there is nothing to do, and
// an instance that skips because another holds the lock tries again soon.
const MAINTENANCE_INTERVAL_MS = 3_600_000;

const config = loadConfig();

const pool = createPool(
  config.databaseUrl,
  config.workerDatabasePoolSize,
);

const maintenance = new PostgresDatabaseMaintenance(pool);

// The simulated providers, by name, which the route plans refer to; the
// drain sends through them once it lands.
const providers = new Map(config.providers.map((settings) => [
  settings.name,
  new SimulatedProvider({
    ...settings,
    clock: systemClock,
    timer: systemTimer,
  }),
]));

await pingDatabase(pool);

console.info(
  'worker started',
  {
    providers: [...providers.keys()],
    routes: Object.fromEntries(config.routePlans.map((plan) => [
      plan.channel,
      plan.providers,
    ])),
  },
);

const heartbeat = setInterval(
  () => {
    pingDatabase(pool).catch((error: unknown) => {
      console.error(
        'worker database heartbeat failed',
        error,
      );
    });
  },
  HEARTBEAT_INTERVAL_MS,
);

// The run in flight, if any: a tick while one runs is skipped, and shutdown
// waits for it before closing the pool.
let maintenanceRun: Promise<void> | undefined;

function startMaintenance(): void {
  maintenanceRun ??= runMaintenance({
    maintenance,
    clock: systemClock,
    retentionMonths: config.messageRetentionMonths,
  }).then(
    (outcome) => {
      if (outcome.status === 'busy') {
        console.info('worker maintenance skipped: another instance is running it');
      } else {
        console.info(
          'worker maintenance done',
          {
            dropped: outcome.retention.length - outcome.kept.length,
            idempotencyKeysExpired: outcome.idempotencyKeys.deleted,
          },
        );
      }

      for (const warning of maintenanceWarnings(outcome)) {
        console.warn(`worker maintenance: ${warning}`);
      }
    },
    (error: unknown) => {
      console.error(
        'worker maintenance failed',
        error,
      );
    },
  ).finally(() => {
    maintenanceRun = undefined;
  });
}

startMaintenance();

const maintenanceTimer = setInterval(
  startMaintenance,
  MAINTENANCE_INTERVAL_MS,
);

async function shutdown(): Promise<void> {
  clearInterval(heartbeat);
  clearInterval(maintenanceTimer);
  await maintenanceRun;
  await pool.end();
  console.info('worker stopped');
}

process.once(
  'SIGINT',
  () => void shutdown(),
);

process.once(
  'SIGTERM',
  () => void shutdown(),
);
