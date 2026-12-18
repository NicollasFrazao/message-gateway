import {
  type SendTextMessageCommand,
  type SendTextMessageCommandOutput,
  ConflictException,
  InternalServerException,
  ThrottlingException,
} from '@aws-sdk/client-pinpoint-sms-voice-v2';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderRequest, ProviderResponse } from '../../../src/application/ports.js';
import {
  type AwsSmsProviderOptions,
  type SmsSendClient,
  AwsSmsProvider,
  createSmsClient,
} from '../../../src/infrastructure/providers/aws-sms-provider.js';
import { deferred, FakeClock } from '../../support/fakes.js';
import { InMemoryProviderIdempotencyStore } from '../../../src/infrastructure/in-memory-provider-idempotency-store.js';

const TIMEOUT_MS = 10_000;
/** The request timeout plus the provider's margin of 5 s. */
const CLAIM_TTL_MS = 15_000;

/** A stubbed SMS client whose `send` a test scripts. */
interface StubClient extends SmsSendClient {
  readonly send: ReturnType<typeof vi.fn<(command: SendTextMessageCommand) => Promise<SendTextMessageCommandOutput>>>;
}

/** A stub that answers every send with the message id `sms-<n>`, counting its calls from 1. */
function acceptingClient(): StubClient {
  let count = 0;

  return {
    send: vi.fn(() => {
      count += 1;

      return Promise.resolve({
        MessageId: `sms-${count}`,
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
function provider(overrides: Partial<AwsSmsProviderOptions> & Pick<AwsSmsProviderOptions, 'client'>): AwsSmsProvider {
  return new AwsSmsProvider({
    name: 'sms_primary',
    originationIdentity: '+15550100',
    messageType: 'transactional',
    timeoutMs: TIMEOUT_MS,
    store: new InMemoryProviderIdempotencyStore(),
    clock: new FakeClock(),
    onStoreError: () => undefined,
    ...overrides,
  });
}

/** An SMS send under `idempotencyKey`. */
function request(idempotencyKey = 'msg-1:1'): ProviderRequest {
  return {
    messageId: 'msg-1',
    idempotencyKey,
    channel: 'sms',
    recipient: '+5511999990000',
    content: {
      text: 'Your code is 123456',
      encoding: 'gsm7',
      segments: 1,
    },
  };
}

/** A 500 the SDK throws for a server fault. */
function serverError(): InternalServerException {
  return new InternalServerException({
    message: 'Internal failure.',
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

describe('AwsSmsProvider', () => {
  it('answers accepted with the MessageId as the provider message id', async () => {
    const client = acceptingClient();

    await expect(provider({ client }).send(request())).resolves.toEqual({
      kind: 'accepted',
      providerMessageId: 'sms-1',
    });
  });

  it('sends the E.164 recipient, the text, the origination identity and TRANSACTIONAL', async () => {
    const client = acceptingClient();

    await provider({ client }).send(request());

    expect(client.send.mock.calls[0]?.[0].input).toEqual({
      DestinationPhoneNumber: '+5511999990000',
      MessageBody: 'Your code is 123456',
      OriginationIdentity: '+15550100',
      MessageType: 'TRANSACTIONAL',
    });
  });

  it('sends PROMOTIONAL when the message type is promotional', async () => {
    const client = acceptingClient();

    await provider({
      client,
      messageType: 'promotional',
    }).send(request());

    expect(client.send.mock.calls[0]?.[0].input.MessageType).toBe('PROMOTIONAL');
  });

  it('answers unsupported_channel for a request of another channel, without calling the service', async () => {
    const client = acceptingClient();

    await expect(provider({ client }).send({
      ...request(),
      channel: 'email',
    })).resolves.toEqual({
      kind: 'permanent_error',
      reason: 'unsupported_channel',
    });

    expect(client.send).not.toHaveBeenCalled();
  });

  it('answers missing_message_id, retryable, when the service answers without a MessageId', async () => {
    const client = scriptedClient();

    client.send.mockResolvedValue({ $metadata: { httpStatusCode: 200 } });

    await expect(provider({ client }).send(request())).resolves.toEqual({
      kind: 'transient_error',
      reason: 'missing_message_id',
    });
  });

  describe('a key repeated', () => {
    it('after accepted calls the service once and replays the answer', async () => {
      const client = acceptingClient();
      const sms = provider({ client });

      const first = await sms.send(request());
      const second = await sms.send(request());

      expect(second).toEqual(first);
      expect(client.send).toHaveBeenCalledTimes(1);
    });

    it('after permanent_error calls the service once and replays the answer', async () => {
      const client = scriptedClient();
      const sms = provider({ client });

      client.send.mockRejectedValue(new ConflictException({
        message: 'The destination phone number is opted out.',
        $metadata: { httpStatusCode: 409 },
        Reason: 'DESTINATION_PHONE_NUMBER_OPTED_OUT',
      }));

      await sms.send(request());

      await expect(sms.send(request())).resolves.toEqual({
        kind: 'permanent_error',
        reason: 'destination_phone_number_opted_out',
      });

      expect(client.send).toHaveBeenCalledTimes(1);
    });

    it.each<[string, () => unknown, ProviderResponse]>([
      [
        'a 5xx',
        serverError,
        {
          kind: 'transient_error',
          reason: 'server_error',
        },
      ],
      [
        'a timeout',
        timeoutError,
        { kind: 'timeout' },
      ],
      [
        'throttling with Retry-After',
        () => Object.assign(
          new ThrottlingException({
            message: 'Rate exceeded.',
            $metadata: { httpStatusCode: 429 },
          }),
          { $response: { headers: { 'retry-after': '2' } } },
        ),
        {
          kind: 'rate_limited',
          retryAt: new Date('2026-12-06T10:00:02.000Z'),
        },
      ],
      [
        'throttling without Retry-After',
        () => new ThrottlingException({
          message: 'Rate exceeded.',
          $metadata: { httpStatusCode: 429 },
        }),
        {
          kind: 'transient_error',
          reason: 'throttled',
        },
      ],
    ])('after %s calls the service again', async (
      _answer,
      error,
      expected,
    ) => {
      const client = scriptedClient();
      const sms = provider({ client });

      client.send
        .mockRejectedValueOnce(error())
        .mockResolvedValueOnce({
          MessageId: 'sms-2',
          $metadata: { httpStatusCode: 200 },
        });

      await expect(sms.send(request())).resolves.toEqual(expected);

      await expect(sms.send(request())).resolves.toEqual({
        kind: 'accepted',
        providerMessageId: 'sms-2',
      });

      expect(client.send).toHaveBeenCalledTimes(2);
    });
  });

  describe('overlapping sends of one key', () => {
    it('in one process join the call in flight: the service is called once and both get its answer', async () => {
      const client = scriptedClient();
      const answer = deferred<SendTextMessageCommandOutput>();
      const sms = provider({ client });

      client.send.mockReturnValue(answer.promise);

      const first = sms.send(request());
      const second = sms.send(request());

      answer.resolve({
        MessageId: 'sms-1',
        $metadata: { httpStatusCode: 200 },
      });

      const expected = {
        kind: 'accepted',
        providerMessageId: 'sms-1',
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

    it('across processes answer send_in_progress to the second worker: the service is called once', async () => {
      const store = new InMemoryProviderIdempotencyStore();
      const client = scriptedClient();
      const answer = deferred<SendTextMessageCommandOutput>();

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
        MessageId: 'sms-1',
        $metadata: { httpStatusCode: 200 },
      });

      await first;

      await expect(workerB.send(request())).resolves.toEqual({
        kind: 'accepted',
        providerMessageId: 'sms-1',
      });

      expect(client.send).toHaveBeenCalledTimes(1);
    });
  });

  describe('the timeout window', () => {
    it('answers timeout and releases the claim, so the retry calls the service again: at least once, the service may have sent', async () => {
      const client = scriptedClient();
      const sms = provider({ client });

      client.send
        .mockRejectedValueOnce(timeoutError())
        .mockResolvedValueOnce({
          MessageId: 'sms-2',
          $metadata: { httpStatusCode: 200 },
        });

      await expect(sms.send(request())).resolves.toEqual({ kind: 'timeout' });

      await expect(sms.send(request())).resolves.toEqual({
        kind: 'accepted',
        providerMessageId: 'sms-2',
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
        providerMessageId: 'sms-1',
      });
    });
  });

  it('answers a network error transient_error and releases the claim, so the retry calls the service again', async () => {
    const client = scriptedClient();
    const sms = provider({ client });

    client.send
      .mockRejectedValueOnce(Object.assign(
        new Error('connect ECONNREFUSED'),
        { code: 'ECONNREFUSED' },
      ))
      .mockResolvedValueOnce({
        MessageId: 'sms-2',
        $metadata: { httpStatusCode: 200 },
      });

    await expect(sms.send(request())).resolves.toEqual({
      kind: 'transient_error',
      reason: 'network_error',
    });

    await expect(sms.send(request())).resolves.toEqual({
      kind: 'accepted',
      providerMessageId: 'sms-2',
    });
  });

  it('releases the claim of an error it does not map, and rethrows it', async () => {
    const client = scriptedClient();
    const sms = provider({ client });

    const refused = Object.assign(
      new Error('Could not load credentials from any providers'),
      { name: 'CredentialsProviderError' },
    );

    client.send
      .mockRejectedValueOnce(refused)
      .mockResolvedValueOnce({
        MessageId: 'sms-2',
        $metadata: { httpStatusCode: 200 },
      });

    await expect(sms.send(request())).rejects.toBe(refused);

    await expect(sms.send(request())).resolves.toEqual({
      kind: 'accepted',
      providerMessageId: 'sms-2',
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
      providerMessageId: 'sms-1',
    });

    expect(onStoreError).toHaveBeenCalledWith(
      down,
      {
        provider: 'sms_primary',
        idempotencyKey: 'msg-1:1',
      },
    );
  });
});

describe('createSmsClient', () => {
  it('builds a client of the given region with the SDK retries off and the request timeout on', async () => {
    const client = createSmsClient({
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
