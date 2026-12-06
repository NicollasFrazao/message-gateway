// Entry point of `npm run account:create -- --name <name>`: creates an
// account and its first API key in the database in DATABASE_URL, and prints
// the key, the only time it is ever shown.
import { parseArgs } from 'node:util';
import { createAccount } from './application/create-account.js';
import { loadConfig } from './config.js';
import { cryptoKeyGenerator, uuidIdGenerator } from './infrastructure/crypto-key-generator.js';
import { createPool } from './infrastructure/database.js';
import { PostgresAccountRepository } from './infrastructure/postgres-account-repository.js';
import { PostgresApiKeyRepository } from './infrastructure/postgres-api-key-repository.js';
import { systemClock } from './infrastructure/system-clock.js';

const { values } = parseArgs({
  options: { name: { type: 'string' } },
  strict: true,
});

if (values.name === undefined) {
  console.error('usage: npm run account:create -- --name <name>');
  process.exit(1);
}

const pool = createPool(
  loadConfig().databaseUrl,
  1,
);

try {
  const created = await createAccount(
    {
      accounts: new PostgresAccountRepository(pool),
      apiKeys: new PostgresApiKeyRepository(pool),
      clock: systemClock,
      ids: uuidIdGenerator,
      keys: cryptoKeyGenerator,
    },
    { name: values.name },
  );

  console.log(`account: ${created.account.id}`);
  console.log(`name:    ${created.account.name}`);
  console.log(`api key: ${created.apiKey}`);
  console.log('Store the key now: only its hash is kept, and it is not shown again.');
} finally {
  await pool.end();
}
