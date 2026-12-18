// Entry point of `npm run smoke:aws -- --email <provider>:<verified address> --sms <provider>:<verified number>`:
// sends one e-mail and one SMS through the named real providers of the configuration (PROVIDER_<NAME>_KIND
// ses or aws_sms), with the default AWS credential chain, and prints each provider's name and MessageId.
// Opt-in and run by the owner against a real AWS account: it costs a message each time, so it is in
// neither CI nor the gate. Each send carries a fresh idempotency key over an in-memory store, so it needs
// no database. It exits 1, with the reason on stderr, on a bad argument, an invalid setting, missing
// credentials or a send that is not accepted.
import { loadConfig } from './config.js';
import { uuidIdGenerator } from './infrastructure/crypto-key-generator.js';
import { awsSmokeClients, runAwsSmoke } from './infrastructure/providers/aws-smoke.js';
import { systemClock } from './infrastructure/system-clock.js';

process.exitCode = await runAwsSmoke({
  argv: process.argv.slice(2),
  loadProviders: () => loadConfig().providers,
  clients: awsSmokeClients,
  ids: uuidIdGenerator,
  clock: systemClock,
  output: {
    info: (line) => {
      console.log(line);
    },
    error: (line) => {
      console.error(line);
    },
  },
});
