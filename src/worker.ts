// Composition root of the worker process. Draining the outbox arrives in a
// later phase; until then the worker only proves its wiring: it reads the
// configuration, checks the database at startup and on an interval, and
// stops cleanly on SIGINT or SIGTERM.
import { loadConfig } from './config.js';
import { createPool, pingDatabase } from './infrastructure/database.js';

const HEARTBEAT_INTERVAL_MS = 30_000;

const config = loadConfig();
const pool = createPool(config.databaseUrl);

await pingDatabase(pool);
console.info('worker started');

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

async function shutdown(): Promise<void> {
  clearInterval(heartbeat);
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
