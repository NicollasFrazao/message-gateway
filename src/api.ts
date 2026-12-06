// Composition root of the API process: reads the configuration, opens the
// pool, builds the HTTP app and listens. The HTTP layer reaches the
// infrastructure only through what this file hands it.
import { loadConfig } from './config.js';
import { buildApp } from './http/app.js';
import { createPool, pingDatabase } from './infrastructure/database.js';

const config = loadConfig();
const pool = createPool(config.databaseUrl);

const app = buildApp({
  probeDatabase: () => pingDatabase(pool),
  logger: { level: config.logLevel },
});

async function shutdown(): Promise<void> {
  await app.close();
  await pool.end();
}

process.once(
  'SIGINT',
  () => void shutdown(),
);

process.once(
  'SIGTERM',
  () => void shutdown(),
);

await app.listen({
  port: config.port,
  host: '0.0.0.0',
});
