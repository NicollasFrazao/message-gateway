import {
  type SendEmailCommand,
  type SendEmailCommandOutput,
  MessageRejected,
  SESv2ServiceException,
  TooManyRequestsException,
} from '@aws-sdk/client-sesv2';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderRequest, ProviderResponse } from '../../../src/application/ports.js';
import {
  type SesEmailProviderOptions,
  type SesSendClient,
  createSesClient,
  SesEmailProvider,
} from '../../../src/infrastructure/providers/ses-email-provider.js';
import { deferred, FakeClock } from '../../support/fakes.js';
import { InMemoryProviderIdempotencyStore } from '../../../src/infrastructure/in-memory-provider-idempotency-store.js';

const TIMEOUT_MS = 10_000;
/** The request timeout plus the provider's margin of 5 s. */
const CLAIM_TTL_MS = 15_000;

/** A stubbed SES client whose `send` a test scripts. */
interface StubClient extends SesSendClient {
  readonly send: ReturnType<typeof vi.fn<(command: SendEmailCommand) => Promise<SendEmailCommandOutput>>>;
}

/** A stub that answers every send with the message id `ses-<n>`, counting its calls from 1. */
function acceptingClient(): StubClient {
  let count = 0;

  return {
    send: vi.fn(() => {
      count += 1;

      return Promise.resolve({
        MessageId: `ses-${count}`,
        $metadata: { httpStatusCode: 200 },
      });
    }),
  };
}

/** A stub whose sends are scripted one by one by the test. */
function scriptedClient(): StubClient {
  return { send: vi.fn() };
}

/** A provider over `client`, the in-memory `store` and `clock`, unless overridden. */
function provider(overrides: Partial<SesEmailProviderOptions> & Pick<SesEmailProviderOptions, 'client'>): SesEmailProvider {
  return new SesEmailProvider({
    name: 'ses_primary',
    fromAddress: 'noreply@example.com',
    configurationSet: null,
    timeoutMs: TIMEOUT_MS,
    store: new InMemoryProviderIdempotencyStore(),
    clock: new FakeClock(),
    onStoreError: () => undefined,
    ...overrides,
  });
}

/** An e-mail send under `idempotencyKey`, with `html` as its HTML part. */
function request(
  idempotencyKey = 'msg-1:1',
  html: string | null = null,
): ProviderRequest {
  return {
    messageId: 'msg-1',
    idempotencyKey,
    channel: 'email',
    recipient: 'ana@example.com',
    content: {
      subject: 'Hello',
      text: 'Hi Ana',
      html,
    },
  };
}

/** A 500 the SDK throws for a server fault. */
function serverError(): SESv2ServiceException {
  return new SESv2ServiceException({
    name: 'InternalFailure',
    message: 'Internal failure.',
    $fault: 'server',
    $metadata: { httpStatusCode: 500 },
  });
}

/** The error the SDK's request handler throws when a request passes its timeout. */
function timeoutError(): Error {
  return Object.assign(
    new Error('a request has exceeded the configured requestTimeout'),
    {
      name: 'TimeoutError',
      code: 'ETIMEDOUT',
    },
  );
}

describe('SesEmailProvider', () => {
  it('answers accepted with the MessageId as the provider message id', async () => {
    const client = acceptingClient();

    await expect(provider({ client }).send(request())).resolves.toEqual({
      kind: 'accepted',
      providerMessageId: 'ses-1',
    });
  });

  it('sends From, To, Subject and Text in UTF-8, with no HTML part or configuration set when none is given', async () => {
    const client = acceptingClient();

    await provider({ client }).send(request());

    expect(client.send.mock.calls[0]?.[0].input).toEqual({
      FromEmailAddress: 'noreply@example.com',
      Destination: { ToAddresses: ['ana@example.com'] },
      Content: {
        Simple: {
          Subject: {
            Data: 'Hello',
            Charset: 'UTF-8',
          },
          Body: {
            Text: {
              Data: 'Hi Ana',
              Charset: 'UTF-8',
            },
          },
        },
      },
    });
  });

  it('adds the HTML part when the content has one, and names the configuration set when one is set', async () => {
    const client = acceptingClient();

    await provider({
      client,
      configurationSet: 'gateway-events',
    }).send(request(
      'msg-1:1',
      '<p>Hi Ana</p>',
    ));

    const input = client.send.mock.calls[0]?.[0].input;

    expect(input?.Content?.Simple?.Body?.Html).toEqual({
      Data: '<p>Hi Ana</p>',
      Charset: 'UTF-8',
    });

    expect(input?.ConfigurationSetName).toBe('gateway-events');
  });

  it('answers unsupported_channel for a request of another channel, without calling SES', async () => {
    const client = acceptingClient();

    await expect(provider({ client }).send({
      ...request(),
      channel: 'sms',
    })).resolves.toEqual({
      kind: 'permanent_error',
      reason: 'unsupported_channel',
    });

    expect(client.send).not.toHaveBeenCalled();
  });

  it('answers ses_missing_message_id, retryable, when SES answers without a MessageId', async () => {
    const client = scriptedClient();

    client.send.mockResolvedValue({ $metadata: { httpStatusCode: 200 } });

    await expect(provider({ client }).send(request())).resolves.toEqual({
      kind: 'transient_error',
      reason: 'ses_missing_message_id',
    });
  });

  describe('a key repeated', () => {
    it('after accepted calls SES once and replays the answer', async () => {
      const client = acceptingClient();
      const ses = provider({ client });

      const first = await ses.send(request());
      const second = await ses.send(request());

      expect(second).toEqual(first);
      expect(client.send).toHaveBeenCalledTimes(1);
    });

    it('after permanent_error calls SES once and replays the answer', async () => {
      const client = scriptedClient();
      const ses = provider({ client });

      client.send.mockRejectedValue(new MessageRejected({
        message: 'Email address is not verified.',
        $metadata: { httpStatusCode: 400 },
      }));

      await ses.send(request());

      await expect(ses.send(request())).resolves.toEqual({
        kind: 'permanent_error',
        reason: 'ses_message_rejected',
      });

      expect(client.send).toHaveBeenCalledTimes(1);
    });

    it.each<[string, () => unknown, ProviderResponse]>([
      [
        'a 5xx',
        serverError,
        {
          kind: 'transient_error',
          reason: 'ses_server_error',
        },
      ],
      [
        'a timeout',
        timeoutError,
        { kind: 'timeout' },
      ],
      [
        'throttling',
        () => new TooManyRequestsException({
          message: 'Maximum sending rate exceeded.',
          $metadata: { httpStatusCode: 429 },
        }),
        {
          kind: 'rate_limited',
          retryAt: new Date('2026-12-06T10:00:01.000Z'),
        },
      ],
    ])('after %s calls SES again', async (
      _answer,
      error,
      expected,
    ) => {
      const client = scriptedClient();
      const ses = provider({ client });

      client.send
        .mockRejectedValueOnce(error())
        .mockResolvedValueOnce({
          MessageId: 'ses-2',
          $metadata: { httpStatusCode: 200 },
        });

      await expect(ses.send(request())).resolves.toEqual(expected);

      await expect(ses.send(request())).resolves.toEqual({
        kind: 'accepted',
        providerMessageId: 'ses-2',
      });

      expect(client.send).toHaveBeenCalledTimes(2);
    });
  });

  describe('overlapping sends of one key', () => {
    it('in one process join the call in flight: SES is called once and both get its answer', async () => {
      const client = scriptedClient();
      const answer = deferred<SendEmailCommandOutput>();
      const ses = provider({ client });

      client.send.mockReturnValue(answer.promise);

      const first = ses.send(request());
      const second = ses.send(request());

      answer.resolve({
        MessageId: 'ses-1',
        $metadata: { httpStatusCode: 200 },
      });

      const expected = {
        kind: 'accepted',
        providerMessageId: 'ses-1',
      };

      await expect(Promise.all([
        first,
        second,
      ])).resolves.toEqual([
        expected,
        expected,
      ]);

      expect(client.send).toHaveBeenCalledTimes(1);
    });

    it('across processes answer send_in_progress to the second worker: SES is called once', async () => {
      const store = new InMemoryProviderIdempotencyStore();
      const client = scriptedClient();
      const answer = deferred<SendEmailCommandOutput>();

      const workerA = provider({
        client,
        store,
      });

      const workerB = provider({
        client,
        store,
      });

      client.send.mockReturnValue(answer.promise);

      const first = workerA.send(request());

      await expect(workerB.send(request())).resolves.toEqual({
        kind: 'transient_error',
        reason: 'send_in_progress',
      });

      answer.resolve({
        MessageId: 'ses-1',
        $metadata: { httpStatusCode: 200 },
      });

      await first;

      await expect(workerB.send(request())).resolves.toEqual({
        kind: 'accepted',
        providerMessageId: 'ses-1',
      });

      expect(client.send).toHaveBeenCalledTimes(1);
    });
  });

  describe('the timeout window', () => {
    it('answers timeout and releases the claim, so the retry calls SES again: at least once, SES may have sent', async () => {
      const client = scriptedClient();
      const ses = provider({ client });

      client.send
        .mockRejectedValueOnce(timeoutError())
        .mockResolvedValueOnce({
          MessageId: 'ses-2',
          $metadata: { httpStatusCode: 200 },
        });

      await expect(ses.send(request())).resolves.toEqual({ kind: 'timeout' });

      await expect(ses.send(request())).resolves.toEqual({
        kind: 'accepted',
        providerMessageId: 'ses-2',
      });

      expect(client.send).toHaveBeenCalledTimes(2);
    });

    it('blocks the key of a crashed worker with send_in_progress until the timeout plus the margin, then takes it over', async () => {
      const store = new InMemoryProviderIdempotencyStore();
      const clock = new FakeClock();
      const crashedClient = scriptedClient();
      const client = acceptingClient();

      // A worker that claimed the key and never came back.
      crashedClient.send.mockReturnValue(new Promise(() => undefined));

      void provider({
        client: crashedClient,
        store,
        clock,
      }).send(request());

      const survivor = provider({
        client,
        store,
        clock,
      });

      clock.advance(CLAIM_TTL_MS - 1);

      await expect(survivor.send(request())).resolves.toEqual({
        kind: 'transient_error',
        reason: 'send_in_progress',
      });

      expect(client.send).not.toHaveBeenCalled();

      clock.advance(1);

      await expect(survivor.send(request())).resolves.toEqual({
        kind: 'accepted',
        providerMessageId: 'ses-1',
      });
    });
  });

  it('releases the claim of an error it does not map, and rethrows it', async () => {
    const client = scriptedClient();
    const ses = provider({ client });

    const refused = Object.assign(
      new Error('connect ECONNREFUSED'),
      { code: 'ECONNREFUSED' },
    );

    client.send
      .mockRejectedValueOnce(refused)
      .mockResolvedValueOnce({
        MessageId: 'ses-2',
        $metadata: { httpStatusCode: 200 },
      });

    await expect(ses.send(request())).rejects.toBe(refused);

    await expect(ses.send(request())).resolves.toEqual({
      kind: 'accepted',
      providerMessageId: 'ses-2',
    });
  });

  it('still answers accepted when the settle fails, and reports the store error', async () => {
    const store = new InMemoryProviderIdempotencyStore();
    const down = new Error('database down');
    const onStoreError = vi.fn();

    vi.spyOn(
      store,
      'settle',
    ).mockRejectedValue(down);

    await expect(provider({
      client: acceptingClient(),
      store,
      onStoreError,
    }).send(request())).resolves.toEqual({
      kind: 'accepted',
      providerMessageId: 'ses-1',
    });

    expect(onStoreError).toHaveBeenCalledWith(
      down,
      {
        provider: 'ses_primary',
        idempotencyKey: 'msg-1:1',
      },
    );
  });
});

describe('createSesClient', () => {
  it('builds a client of the given region with the SDK retries off and the request timeout on', async () => {
    const client = createSesClient({
      region: 'eu-west-1',
      timeoutMs: 1234,
    }) as unknown as {
      config: {
        maxAttempts: () => Promise<number>;
        region: () => Promise<string>;
        requestHandler: { configProvider: Promise<Record<string, unknown>> };
      };
    };

    await expect(client.config.maxAttempts()).resolves.toBe(1);
    await expect(client.config.region()).resolves.toBe('eu-west-1');

    await expect(client.config.requestHandler.configProvider).resolves.toMatchObject({
      requestTimeout: 1234,
      connectionTimeout: 1234,
      throwOnRequestTimeout: true,
    });
  });
});
