import { parseArgs } from 'node:util';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import type {
  Clock,
  IdGenerator,
  Provider,
  ProviderRequest,
  ProviderResponse,
} from '../../application/ports.js';
import type { Channel } from '../../domain/channel.js';
import { InMemoryProviderIdempotencyStore } from '../in-memory-provider-idempotency-store.js';
import type { ProviderIdempotencyStore } from '../provider-idempotency-store.js';
import {
  type SmsClientSettings,
  type SmsSendClient,
  AwsSmsProvider,
  createSmsClient,
} from './aws-sms-provider.js';
import {
  type SesClientSettings,
  type SesSendClient,
  createSesClient,
  SesEmailProvider,
} from './ses-email-provider.js';

/** How the script is run, printed with every argument error. */
const USAGE = 'usage: npm run smoke:aws -- --email <provider>:<verified address> --sms <provider>:<verified number>';

/** What a smoke run reports when the SDK's default chain finds no credentials. */
export const NO_CREDENTIALS_MESSAGE = 'no AWS credentials found in the default chain (environment, profile or role)';

/** The name of the error the SDK throws when no provider of its credential chain has credentials. */
const CREDENTIALS_PROVIDER_ERROR = 'CredentialsProviderError';

/** The separator of a provider's name and the recipient in `--email` and `--sms`. */
const TARGET_SEPARATOR = ':';

/** The subject and text of the smoke e-mail. */
const SMOKE_EMAIL = {
  subject: 'message-gateway smoke test',
  text: 'This e-mail was sent by npm run smoke:aws to check the gateway\'s Amazon SES provider.',
  html: null,
} as const;

/** The smoke SMS: GSM-7 and one segment, so it costs one message. */
const SMOKE_SMS = {
  text: 'message-gateway smoke test: AWS End User Messaging SMS provider check.',
  encoding: 'gsm7',
  segments: 1,
} as const;

/** The exit code of a run that sent everything it was asked to. */
const EXIT_SUCCESS = 0;

/** The exit code of a run that stopped on an argument, a setting, the credentials or a send. */
const EXIT_FAILURE = 1;

/** One send the run was asked for: a configured provider's name and the recipient it sends to. */
interface SmokeTarget {
  readonly channel: Channel;
  readonly provider: string;
  /** A sender-verified address for e-mail, an E.164 number for SMS, as given on the command line. */
  readonly recipient: string;
}

/** The settings of a configured provider the run reads: its kind, and for a real one how it sends. */
type SmokeProviderSettings =
  | {
    readonly kind: 'simulated';
    readonly name: string;
    readonly channel: Channel;
  }
  | {
    readonly kind: 'ses';
    readonly name: string;
    readonly channel: 'email';
    readonly region: string;
    readonly fromAddress: string;
    readonly configurationSet: string | null;
    readonly timeoutMs: number;
  }
  | {
    readonly kind: 'aws_sms';
    readonly name: string;
    readonly channel: 'sms';
    readonly region: string;
    readonly originationIdentity: string;
    readonly messageType: 'transactional' | 'promotional';
    readonly timeoutMs: number;
  };

/** A real provider's settings, the ones the run builds a provider from. */
type RealProviderSettings = Exclude<SmokeProviderSettings, { kind: 'simulated' }>;

/** What a smoke run reaches AWS through, so a test can stub every call. */
export interface AwsSmokeClients {
  /** Builds the SES client of an `ses` provider. */
  readonly ses: (settings: SesClientSettings) => SesSendClient;
  /** Builds the SMS client of an `aws_sms` provider. */
  readonly sms: (settings: SmsClientSettings) => SmsSendClient;

  /**
   * Resolves the credentials of the SDK's default chain in `region`, without sending anything.
   *
   * @throws The SDK's `CredentialsProviderError` When no source of the chain has credentials.
   */
  readonly checkCredentials: (region: string) => Promise<void>;
}

/** Where a smoke run writes: one line at a time, results to `info` and failures to `error`. */
interface SmokeOutput {
  readonly info: (line: string) => void;
  readonly error: (line: string) => void;
}

/** What a smoke run reads, builds and writes. */
export interface AwsSmokeOptions {
  /** The command line arguments after `--`. */
  readonly argv: readonly string[];

  /**
   * Reads the configured providers, `loadConfig().providers` in the script.
   *
   * @throws {@link Error} Naming every invalid variable when the configuration does not parse.
   */
  readonly loadProviders: () => readonly SmokeProviderSettings[];
  readonly clients: AwsSmokeClients;
  /** Where each send's message id, and so its idempotency key, comes from: a fresh one per run. */
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly output: SmokeOutput;
}

/** A failure the run reports as it is and stops on, with exit code 1. */
class SmokeFailure extends Error {}

/** The clients of the real SDK: the gateway's own builders, and the default credential chain. */
export const awsSmokeClients: AwsSmokeClients = {
  ses: createSesClient,
  sms: createSmsClient,
  /** {@inheritDoc AwsSmokeClients.checkCredentials} */
  checkCredentials: async (region) => {
    const client = new SESv2Client({ region });

    try {
      // Resolving the credentials reaches no AWS service; the values are dropped, never printed.
      await client.config.credentials();
    } finally {
      client.destroy();
    }
  },
};

// One target per option given, e-mail first; a failure with the usage when an option is unknown, a
// value is not <provider>:<recipient>, or neither option is given.
function parseSmokeArguments(argv: readonly string[]): SmokeTarget[] {
  let values: {
    email?: string;
    sms?: string;
  };

  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        email: { type: 'string' },
        sms: { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    throw new SmokeFailure(`${messageOf(error)}\n${USAGE}`);
  }

  const targets = [
    target(
      'email',
      values.email,
    ),
    target(
      'sms',
      values.sms,
    ),
  ].filter((found) => found !== undefined);

  if (targets.length === 0) {
    throw new SmokeFailure(`nothing to send: give --email, --sms or both\n${USAGE}`);
  }

  return targets;
}

/**
 * Runs `npm run smoke:aws`: sends one e-mail and one SMS through the named real providers and prints
 * each provider's name and `MessageId`.
 *
 * @remarks
 * Every target is checked before anything is sent: the arguments, the configuration, that each named
 * provider is configured, real and of the option's channel, and that the default chain has
 * credentials. Each send carries a fresh idempotency key over an in-memory idempotency store, so the
 * run needs no database and never replays an earlier run's answer. The credentials are resolved by the
 * SDK and never printed. It never throws: every failure is written to `output.error`.
 *
 * @returns The exit code: 0 when every send was accepted, 1 otherwise.
 */
export async function runAwsSmoke(options: AwsSmokeOptions): Promise<number> {
  try {
    const targets = parseSmokeArguments(options.argv);
    const providers = loadProviders(options);

    const resolved = targets.map((each) => ({
      target: each,
      settings: realProvider(
        providers,
        each,
      ),
    }));

    await checkCredentials(
      options.clients,
      resolved.map((each) => each.settings.region),
    );

    const store = new InMemoryProviderIdempotencyStore();
    let isEveryAccepted = true;

    for (const {
      target: each,
      settings,
    } of resolved) {
      const isAccepted = await sendOne(
        options,
        {
          target: each,
          provider: buildProvider(
            options,
            settings,
            store,
          ),
        },
      );

      isEveryAccepted &&= isAccepted;
    }

    return isEveryAccepted ? EXIT_SUCCESS : EXIT_FAILURE;
  } catch (error) {
    options.output.error(`smoke:aws: ${messageOf(error)}`);

    return EXIT_FAILURE;
  }
}

// The target of one option, or `undefined` when the option was not given.
function target(
  channel: Channel,
  value: string | undefined,
): SmokeTarget | undefined {
  if (value === undefined) {
    return undefined;
  }

  const separator = value.indexOf(TARGET_SEPARATOR);

  const provider = value.slice(
    0,
    Math.max(
      separator,
      0,
    ),
  ).trim();

  const recipient = value.slice(separator + 1).trim();

  if (
    separator < 0
    || provider === ''
    || recipient === ''
  ) {
    throw new SmokeFailure(`--${channel} takes <provider>:<recipient>\n${USAGE}`);
  }

  return {
    channel,
    provider: provider.toLowerCase(),
    recipient,
  };
}

// The configured providers, or a failure naming every invalid variable.
function loadProviders(options: AwsSmokeOptions): readonly SmokeProviderSettings[] {
  try {
    return options.loadProviders();
  } catch (error) {
    throw new SmokeFailure(messageOf(error));
  }
}

// The settings of the real provider a target names, or a failure saying why it cannot send.
function realProvider(
  providers: readonly SmokeProviderSettings[],
  each: SmokeTarget,
): RealProviderSettings {
  const settings = providers.find((provider) => provider.name === each.provider);
  const variable = `PROVIDER_${each.provider.toUpperCase()}_KIND`;

  if (settings === undefined) {
    throw new SmokeFailure(`provider "${each.provider}" is not configured: PROVIDERS does not list it`);
  }

  if (settings.kind === 'simulated') {
    throw new SmokeFailure(`provider "${each.provider}" is simulated, not a real provider: set ${variable} to ses or aws_sms`);
  }

  if (settings.channel !== each.channel) {
    throw new SmokeFailure(`provider "${each.provider}" delivers ${settings.channel}, not ${each.channel}: name it with --${settings.channel}`);
  }

  return settings;
}

/** Resolves the default chain's credentials once per region, or fails with the message the issue asks for. */
async function checkCredentials(
  clients: AwsSmokeClients,
  regions: readonly string[],
): Promise<void> {
  for (const region of new Set(regions)) {
    try {
      await clients.checkCredentials(region);
    } catch (error) {
      throw new SmokeFailure(isMissingCredentials(error) ? NO_CREDENTIALS_MESSAGE : `could not resolve AWS credentials: ${messageOf(error)}`);
    }
  }
}

/** Builds the provider of `settings`, as the worker does, over the run's store. */
function buildProvider(
  options: AwsSmokeOptions,
  settings: RealProviderSettings,
  store: ProviderIdempotencyStore,
): Provider {
  // The in-memory store never throws, so there is nothing to report after a send.
  const onStoreError = (): void => undefined;

  if (settings.kind === 'ses') {
    return new SesEmailProvider({
      name: settings.name,
      fromAddress: settings.fromAddress,
      configurationSet: settings.configurationSet,
      client: options.clients.ses(settings),
      timeoutMs: settings.timeoutMs,
      store,
      clock: options.clock,
      onStoreError,
    });
  }

  return new AwsSmsProvider({
    name: settings.name,
    originationIdentity: settings.originationIdentity,
    messageType: settings.messageType,
    client: options.clients.sms(settings),
    timeoutMs: settings.timeoutMs,
    store,
    clock: options.clock,
    onStoreError,
  });
}

/** Sends the target's message once and prints how it ended; whether it was accepted. */
async function sendOne(
  options: AwsSmokeOptions,
  send: {
    target: SmokeTarget;
    provider: Provider;
  },
): Promise<boolean> {
  const messageId = `smoke-${options.ids.next()}`;

  const request: ProviderRequest = {
    messageId,
    idempotencyKey: `${messageId}:1`,
    channel: send.target.channel,
    recipient: send.target.recipient,
    content: send.target.channel === 'email' ? SMOKE_EMAIL : SMOKE_SMS,
  };

  let response: ProviderResponse;

  try {
    response = await send.provider.send(request);
  } catch (error) {
    const reason = isMissingCredentials(error) ? NO_CREDENTIALS_MESSAGE : messageOf(error);

    options.output.error(`smoke:aws: ${send.provider.name} (${send.target.channel}) failed: ${reason}`);

    return false;
  }

  if (response.kind === 'accepted') {
    options.output.info(`${send.provider.name} (${send.target.channel}) accepted: MessageId ${response.providerMessageId}`);

    return true;
  }

  options.output.error(`smoke:aws: ${send.provider.name} (${send.target.channel}) answered ${describe(response)}`);

  return false;
}

/** A provider answer other than `accepted`, as the run prints it: its kind and its reason. */
function describe(response: Exclude<ProviderResponse, { kind: 'accepted' }>): string {
  if (response.kind === 'rate_limited') {
    return `rate_limited: retry at ${response.retryAt.toISOString()}`;
  }

  if (response.kind === 'timeout') {
    return 'timeout: the provider did not answer in time and may have sent';
  }

  return `${response.kind}: ${response.reason}`;
}

/** Whether `error` is the SDK's report that its default chain found no credentials. */
function isMissingCredentials(error: unknown): boolean {
  return error instanceof Error && error.name === CREDENTIALS_PROVIDER_ERROR;
}

/** The message of a thrown value, without its stack. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
