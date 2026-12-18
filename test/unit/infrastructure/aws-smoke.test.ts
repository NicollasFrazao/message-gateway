import {
  type SendEmailCommand,
  MessageRejected,
} from '@aws-sdk/client-sesv2';
import type { SendTextMessageCommand } from '@aws-sdk/client-pinpoint-sms-voice-v2';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/config.js';
import {
  type AwsSmokeClients,
  type AwsSmokeOptions,
  NO_CREDENTIALS_MESSAGE,
  runAwsSmoke,
} from '../../../src/infrastructure/providers/aws-smoke.js';
import { FakeClock, sequentialIds } from '../../support/fakes.js';

/** An SES e-mail provider and an AWS SMS one, with their required settings, beside the simulated defaults. */
const REAL_PROVIDERS = {
  PROVIDER_EMAIL_PRIMARY_KIND: 'ses',
  PROVIDER_EMAIL_PRIMARY_REGION: 'eu-west-1',
  PROVIDER_EMAIL_PRIMARY_FROM_ADDRESS: 'noreply@example.com',
  PROVIDER_SMS_PRIMARY_KIND: 'aws_sms',
  PROVIDER_SMS_PRIMARY_REGION: 'us-east-1',
  PROVIDER_SMS_PRIMARY_ORIGINATION_IDENTITY: '+15550100',
};

const BOTH = [
  '--email',
  'email_primary:ana@example.com',
  '--sms',
  'sms_primary:+5511999990000',
];

/** The SDK's error when no source of the default chain has credentials. */
function credentialsProviderError(): Error {
  return Object.assign(
    new Error('Could not load credentials from any providers'),
    { name: 'CredentialsProviderError' },
  );
}

/** Clients that accept every send, with the message ids `ses-1` and `sms-1`, and find credentials. */
function acceptingClients() {
  const sesSend = vi.fn((command: SendEmailCommand) => Promise.resolve({
    MessageId: 'ses-1',
    $metadata: { httpStatusCode: 200 },
    command,
  }));

  const smsSend = vi.fn((command: SendTextMessageCommand) => Promise.resolve({
    MessageId: 'sms-1',
    $metadata: { httpStatusCode: 200 },
    command,
  }));

  const checkCredentials = vi.fn<(region: string) => Promise<void>>(() => Promise.resolve());

  return {
    sesSend,
    smsSend,
    checkCredentials,
    clients: {
      ses: () => ({ send: sesSend }),
      sms: () => ({ send: smsSend }),
      checkCredentials,
    } satisfies AwsSmokeClients,
  };
}

/** Runs the smoke with `argv`, the configuration of `env` and `clients`, and keeps what it printed. */
async function run(input: {
  argv: readonly string[];
  env?: NodeJS.ProcessEnv;
  clients?: AwsSmokeClients;
  loadProviders?: AwsSmokeOptions['loadProviders'];
}) {
  const info: string[] = [];
  const errors: string[] = [];

  const code = await runAwsSmoke({
    argv: input.argv,
    loadProviders: input.loadProviders ?? (() => loadConfig(input.env ?? REAL_PROVIDERS).providers),
    clients: input.clients ?? acceptingClients().clients,
    ids: sequentialIds('run'),
    clock: new FakeClock(),
    output: {
      info: (line) => info.push(line),
      error: (line) => errors.push(line),
    },
  });

  return {
    code,
    info,
    errors,
  };
}

describe('runAwsSmoke', () => {
  it('sends one e-mail and one SMS, prints each provider and MessageId, and exits 0', async () => {
    const stub = acceptingClients();

    const result = await run({
      argv: BOTH,
      clients: stub.clients,
    });

    expect(result).toEqual({
      code: 0,
      info: [
        'email_primary (email) accepted: MessageId ses-1',
        'sms_primary (sms) accepted: MessageId sms-1',
      ],
      errors: [],
    });

    expect(stub.checkCredentials.mock.calls).toEqual([
      ['eu-west-1'],
      ['us-east-1'],
    ]);

    expect(stub.sesSend.mock.calls[0]?.[0].input).toMatchObject({
      FromEmailAddress: 'noreply@example.com',
      Destination: { ToAddresses: ['ana@example.com'] },
    });

    expect(stub.smsSend.mock.calls[0]?.[0].input).toMatchObject({
      DestinationPhoneNumber: '+5511999990000',
      OriginationIdentity: '+15550100',
    });
  });

  it('sends only the part it is given', async () => {
    const stub = acceptingClients();

    const result = await run({
      argv: [
        '--sms',
        'SMS_PRIMARY:+5511999990000',
      ],
      clients: stub.clients,
    });

    expect(result.code).toBe(0);
    expect(result.info).toEqual(['sms_primary (sms) accepted: MessageId sms-1']);
    expect(stub.sesSend).not.toHaveBeenCalled();
  });

  it('checks the credentials once for providers in the same region', async () => {
    const stub = acceptingClients();

    await run({
      argv: BOTH,
      env: {
        ...REAL_PROVIDERS,
        PROVIDER_SMS_PRIMARY_REGION: 'eu-west-1',
      },
      clients: stub.clients,
    });

    expect(stub.checkCredentials.mock.calls).toEqual([['eu-west-1']]);
  });
});

describe('runAwsSmoke arguments', () => {
  it.each([
    [
      [],
      /nothing to send: give --email, --sms or both/,
    ],
    [
      [
        '--push',
        'push_primary:token',
      ],
      /Unknown option '--push'/,
    ],
    [
      [
        'email_primary:ana@example.com',
      ],
      /positional argument/,
    ],
    [
      [
        '--email',
        'email_primary',
      ],
      /--email takes <provider>:<recipient>/,
    ],
    [
      [
        '--sms',
        ':+5511999990000',
      ],
      /--sms takes <provider>:<recipient>/,
    ],
    [
      [
        '--email',
        'email_primary: ',
      ],
      /--email takes <provider>:<recipient>/,
    ],
  ])('refuses %j with the usage and exit code 1', async (
    argv,
    message,
  ) => {
    const stub = acceptingClients();

    const result = await run({
      argv,
      clients: stub.clients,
    });

    expect(result.code).toBe(1);
    expect(result.info).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(message);
    expect(result.errors[0]).toContain('usage: npm run smoke:aws -- --email <provider>:<verified address> --sms <provider>:<verified number>');
    expect(stub.checkCredentials).not.toHaveBeenCalled();
  });
});

describe('runAwsSmoke settings', () => {
  it('names the missing variable, as the startup validation does', async () => {
    const result = await run({
      argv: BOTH,
      env: {
        PROVIDER_EMAIL_PRIMARY_KIND: 'ses',
        PROVIDER_EMAIL_PRIMARY_FROM_ADDRESS: 'noreply@example.com',
      },
    });

    expect(result.code).toBe(1);
    expect(result.errors).toEqual([expect.stringMatching(/^smoke:aws: invalid configuration: .*PROVIDER_EMAIL_PRIMARY_REGION: is required by a ses provider/)]);
  });

  it('refuses a provider PROVIDERS does not list', async () => {
    const result = await run({
      argv: [
        '--email',
        'ses_main:ana@example.com',
      ],
    });

    expect(result.code).toBe(1);
    expect(result.errors).toEqual(['smoke:aws: provider "ses_main" is not configured: PROVIDERS does not list it']);
  });

  it('refuses a simulated provider', async () => {
    const result = await run({
      argv: BOTH,
      env: {},
    });

    expect(result.code).toBe(1);
    expect(result.errors).toEqual(['smoke:aws: provider "email_primary" is simulated, not a real provider: set PROVIDER_EMAIL_PRIMARY_KIND to ses or aws_sms']);
  });

  it('refuses a real provider named with the option of another channel', async () => {
    const result = await run({
      argv: [
        '--email',
        'sms_primary:ana@example.com',
      ],
    });

    expect(result.code).toBe(1);
    expect(result.errors).toEqual(['smoke:aws: provider "sms_primary" delivers sms, not email: name it with --sms']);
  });

  it('checks every target before it sends anything', async () => {
    const stub = acceptingClients();

    const result = await run({
      argv: [
        '--email',
        'email_primary:ana@example.com',
        '--sms',
        'sms_backup:+5511999990000',
      ],
      clients: stub.clients,
    });

    expect(result.code).toBe(1);
    expect(result.errors).toEqual(['smoke:aws: provider "sms_backup" is simulated, not a real provider: set PROVIDER_SMS_BACKUP_KIND to ses or aws_sms']);
    expect(stub.sesSend).not.toHaveBeenCalled();
  });

  it('reports a value thrown by the configuration as it is', async () => {
    const result = await run({
      argv: BOTH,
      loadProviders: () => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- the run must report any thrown value, not only an Error
        throw 'unreadable';
      },
    });

    expect(result.errors).toEqual(['smoke:aws: unreadable']);
  });
});

describe('runAwsSmoke credentials', () => {
  it('fails before any send when the default chain has no credentials', async () => {
    const stub = acceptingClients();

    stub.checkCredentials.mockRejectedValue(credentialsProviderError());

    const result = await run({
      argv: BOTH,
      clients: stub.clients,
    });

    expect(result.code).toBe(1);
    expect(result.errors).toEqual([`smoke:aws: ${NO_CREDENTIALS_MESSAGE}`]);
    expect(NO_CREDENTIALS_MESSAGE).toBe('no AWS credentials found in the default chain (environment, profile or role)');
    expect(stub.sesSend).not.toHaveBeenCalled();
    expect(stub.smsSend).not.toHaveBeenCalled();
  });

  it('reports another failure of the credential chain with its message', async () => {
    const stub = acceptingClients();

    stub.checkCredentials.mockRejectedValue(new Error('Profile gateway could not be found'));

    const result = await run({
      argv: BOTH,
      clients: stub.clients,
    });

    expect(result.errors).toEqual(['smoke:aws: could not resolve AWS credentials: Profile gateway could not be found']);
  });

  it('reports missing credentials the SMS client throws during a send', async () => {
    const stub = acceptingClients();

    stub.smsSend.mockRejectedValue(credentialsProviderError());

    const result = await run({
      argv: BOTH,
      clients: stub.clients,
    });

    expect(result.code).toBe(1);
    expect(result.info).toEqual(['email_primary (email) accepted: MessageId ses-1']);
    expect(result.errors).toEqual([`smoke:aws: sms_primary (sms) failed: ${NO_CREDENTIALS_MESSAGE}`]);
  });
});

describe('runAwsSmoke answers', () => {
  it('prints a permanent refusal with its reason and exits 1, still sending the other part', async () => {
    const stub = acceptingClients();

    stub.sesSend.mockRejectedValue(new MessageRejected({
      message: 'Email address is not verified.',
      $metadata: { httpStatusCode: 400 },
    }));

    const result = await run({
      argv: BOTH,
      clients: stub.clients,
    });

    expect(result).toEqual({
      code: 1,
      info: ['sms_primary (sms) accepted: MessageId sms-1'],
      errors: ['smoke:aws: email_primary (email) answered permanent_error: ses_message_rejected'],
    });
  });

  it('prints a throttled send with when to retry', async () => {
    const stub = acceptingClients();

    stub.sesSend.mockRejectedValue(Object.assign(
      new Error('Too many requests.'),
      {
        name: 'TooManyRequestsException',
        $metadata: { httpStatusCode: 429 },
      },
    ));

    const result = await run({
      argv: [
        '--email',
        'email_primary:ana@example.com',
      ],
      clients: stub.clients,
    });

    expect(result.errors).toEqual(['smoke:aws: email_primary (email) answered rate_limited: retry at 2026-12-06T10:00:01.000Z']);
  });

  it('prints a send that timed out', async () => {
    const stub = acceptingClients();

    stub.smsSend.mockRejectedValue(Object.assign(
      new Error('Request timed out.'),
      { name: 'TimeoutError' },
    ));

    const result = await run({
      argv: [
        '--sms',
        'sms_primary:+5511999990000',
      ],
      clients: stub.clients,
    });

    expect(result.errors).toEqual(['smoke:aws: sms_primary (sms) answered timeout: the provider did not answer in time and may have sent']);
  });

  it('prints a send that threw with its message', async () => {
    const stub = acceptingClients();

    stub.sesSend.mockRejectedValue(new Error('connect ECONNREFUSED'));

    const result = await run({
      argv: [
        '--email',
        'email_primary:ana@example.com',
      ],
      clients: stub.clients,
    });

    expect(result.errors).toEqual(['smoke:aws: email_primary (email) failed: connect ECONNREFUSED']);
  });
});
