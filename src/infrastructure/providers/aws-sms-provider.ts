import {
  type SendTextMessageCommandOutput,
  type SendTextMessageRequest,
  PinpointSMSVoiceV2Client,
  SendTextMessageCommand,
} from '@aws-sdk/client-pinpoint-sms-voice-v2';
import type {
  Clock,
  Provider,
  ProviderRequest,
  ProviderResponse,
} from '../../application/ports.js';
import type { SmsContent } from '../../domain/content.js';
import type { ProviderIdempotencyStore, ProviderSendKey } from '../provider-idempotency-store.js';
import { type AwsErrorFields, isAwsTimeout, isServerError } from './aws-errors.js';
import { IdempotentSend } from './idempotent-send.js';

/**
 * What a claim holds beyond the request timeout, so a call still running when its timeout fires has
 * ended before another worker may take the claim over.
 */
const SMS_CLAIM_MARGIN_MS = 5000;
const MS_PER_SECOND = 1000;
/** The reason a provider gives for a message of a channel it does not deliver. */
const UNSUPPORTED_CHANNEL = 'unsupported_channel';
/** The reason of an answer without the `MessageId` an accepted send carries. */
const MISSING_MESSAGE_ID = 'missing_message_id';
/** The header, in the lower case the SDK keeps it in, that says how long a throttled caller waits. */
const RETRY_AFTER_HEADER = 'retry-after';
/** A `Retry-After` given in seconds rather than as a date. */
const RETRY_AFTER_SECONDS_PATTERN = /^\d+$/;
/** A `Reason` the service gives, in upper snake case, such as `DESTINATION_PHONE_NUMBER_OPTED_OUT`. */
const SERVICE_REASON_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/** The service errors answered the same whatever they carry, by error name. */
const SMS_ERROR_ANSWERS: ReadonlyMap<string, ProviderResponse> = new Map<string, ProviderResponse>([
  [
    'ServiceQuotaExceededException',
    transient('service_quota_exceeded'),
  ],
  [
    'ResourceNotFoundException',
    {
      kind: 'permanent_error',
      reason: 'origination_identity_not_found',
    },
  ],
  [
    'AccessDeniedException',
    transient('access_denied'),
  ],
  [
    'InternalServerException',
    transient('server_error'),
  ],
]);

/** The service errors refused for good, with the reason used when the error carries no `Reason`. */
const PERMANENT_WITH_REASON: ReadonlyMap<string, string> = new Map([
  [
    'ValidationException',
    'validation_error',
  ],
  [
    'ConflictException',
    'conflict',
  ],
]);

/** The socket error codes of a call that never reached the service, or lost its connection. */
const NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

/** The one call of the SMS client an {@link AwsSmsProvider} makes, so a test can stub it. */
export interface SmsSendClient {
  /**
   * Sends one text message.
   *
   * @throws Whatever the SDK throws: a service exception, a timeout or a network error.
   */
  send(command: SendTextMessageCommand): Promise<SendTextMessageCommandOutput>;
}

/** The settings an AWS End User Messaging SMS client is built with. */
export interface SmsClientSettings {
  /** The AWS region of the endpoint, such as `eu-west-1`. */
  readonly region: string;
  /** How long, in milliseconds, a connection and a request may each take before the call times out. */
  readonly timeoutMs: number;
}

/**
 * Builds the AWS End User Messaging SMS client an {@link AwsSmsProvider} sends through.
 *
 * @remarks
 * The SDK's own retries are off (`maxAttempts: 1`): delivery's retry policy and the breakers own the
 * retries. A connection or a request past `timeoutMs` fails the call with a `TimeoutError`, which
 * {@link mapSmsError} answers `timeout`. No credentials are passed, so the SDK takes them from its
 * default chain only (the environment, the shared files, the instance or task role); the gateway never
 * holds AWS keys. Nothing reaches AWS until the first send.
 */
export function createSmsClient(settings: SmsClientSettings): SmsSendClient {
  return new PinpointSMSVoiceV2Client({
    region: settings.region,
    maxAttempts: 1,
    requestHandler: {
      requestTimeout: settings.timeoutMs,
      connectionTimeout: settings.timeoutMs,
      // Without it the handler only logs a request past its timeout and
      // keeps waiting, so the claim could expire under a live call.
      throwOnRequestTimeout: true,
    },
  });
}

/** What an {@link AwsSmsProvider} sends as, and what it runs on. */
export interface AwsSmsProviderOptions {
  /** The configured name of the provider. */
  readonly name: string;
  /** The phone number, sender id or pool the texts are sent from, or one of their ids or ARNs. */
  readonly originationIdentity: string;
  /** Whether the texts are sent as `transactional` or `promotional`. */
  readonly messageType: 'transactional' | 'promotional';
  /** The SMS client, built by {@link createSmsClient} or stubbed. */
  readonly client: SmsSendClient;
  /** The request timeout, in milliseconds, the client was built with; the claims outlast it. */
  readonly timeoutMs: number;
  /** The record of the sends, shared by every worker. */
  readonly store: ProviderIdempotencyStore;
  /** What the claims and the `Retry-After` of a throttled send are timed on. */
  readonly clock: Clock;
  /** Hears a settle or a release that threw after the service answered. */
  readonly onStoreError: (
    error: unknown,
    key: ProviderSendKey,
  ) => void;
}

/**
 * Delivers SMS through AWS End User Messaging SMS, with the `SendTextMessage` of its v2 API.
 *
 * @remarks
 * `SendTextMessage` takes no idempotency token, so each send goes through an {@link IdempotentSend}
 * over the provider idempotency store: a key the service accepted or refused for good is never sent
 * again, by this worker or another. Each claim holds for the request timeout plus a margin. The
 * `MessageId` the service answers is the provider message id. Errors become answers through
 * {@link mapSmsError}; an error it does not map is rethrown.
 */
export class AwsSmsProvider implements Provider {
  /** {@inheritDoc Provider.name} */
  readonly name: string;

  /** {@inheritDoc Provider.channel} */
  readonly channel = 'sms';

  readonly #options: AwsSmsProviderOptions;

  readonly #sends: IdempotentSend;

  constructor(options: AwsSmsProviderOptions) {
    this.name = options.name;
    this.#options = options;

    this.#sends = new IdempotentSend({
      store: options.store,
      provider: options.name,
      clock: options.clock,
      claimTtlMs: options.timeoutMs + SMS_CLAIM_MARGIN_MS,
      onStoreError: options.onStoreError,
    });
  }

  /** {@inheritDoc Provider.send} */
  async send(request: ProviderRequest): Promise<ProviderResponse> {
    if (request.channel !== this.channel) {
      return {
        kind: 'permanent_error',
        reason: UNSUPPORTED_CHANNEL,
      };
    }

    return this.#sends.send(
      request.idempotencyKey,
      async () => this.#call(request),
    );
  }

  async #call(request: ProviderRequest): Promise<ProviderResponse> {
    let output: SendTextMessageCommandOutput;

    try {
      output = await this.#options.client.send(new SendTextMessageCommand(this.#input(request)));
    } catch (error) {
      const response = mapSmsError(
        error,
        this.#options.clock.now(),
      );

      if (response === undefined) {
        throw error;
      }

      return response;
    }

    if (
      output.MessageId === undefined
      || output.MessageId === ''
    ) {
      return transient(MISSING_MESSAGE_ID);
    }

    return {
      kind: 'accepted',
      providerMessageId: output.MessageId,
    };
  }

  #input(request: ProviderRequest): SendTextMessageRequest {
    // The channel was checked, so the content is an SMS's, and the recipient is in E.164.
    const content = request.content as SmsContent;

    return {
      DestinationPhoneNumber: request.recipient,
      MessageBody: content.text,
      OriginationIdentity: this.#options.originationIdentity,
      MessageType: this.#options.messageType === 'promotional' ? 'PROMOTIONAL' : 'TRANSACTIONAL',
    };
  }
}

/**
 * Maps an error the AWS End User Messaging SMS client threw to the provider's answer, or `undefined`
 * for one the caller rethrows.
 *
 * @remarks
 * Throttling is `rate_limited` until the time `Retry-After` gives, or a `transient_error` `throttled`
 * without one. A `ValidationException` or a `ConflictException` (an opted-out destination among them)
 * is a `permanent_error` whose reason is the error's `Reason` in snake case; a missing origination
 * identity is a `permanent_error` too. A quota, a denied access, a server fault and a network error
 * are `transient_error`, so the breaker opens and the route fails over. A timeout is a `timeout`: the
 * service may have sent. Any other service error is a `transient_error`, as an unknown answer never
 * fails a message for good. Anything else, such as a thrown string, is not mapped.
 *
 * @param error - What the client threw.
 * @param now - When it threw, the start of a `Retry-After` given in seconds.
 */
export function mapSmsError(
  error: unknown,
  now: Date,
): ProviderResponse | undefined {
  if (
    typeof error !== 'object'
    || error === null
  ) {
    return undefined;
  }

  const fields = error as AwsErrorFields & {
    readonly Reason?: unknown;
    readonly $response?: { readonly headers?: unknown };
  };

  const name = typeof fields.name === 'string' ? fields.name : '';

  if (name === 'ThrottlingException') {
    return throttled(
      fields.$response?.headers,
      now,
    );
  }

  const named = SMS_ERROR_ANSWERS.get(name);

  if (named !== undefined) {
    return named;
  }

  const fallbackReason = PERMANENT_WITH_REASON.get(name);

  if (fallbackReason !== undefined) {
    return {
      kind: 'permanent_error',
      reason: snakeCaseReason(fields.Reason) ?? fallbackReason,
    };
  }

  return unnamedAnswer(fields);
}

/** Answers an error no name maps: a timeout, a network error, or a service error by its status. */
function unnamedAnswer(fields: AwsErrorFields): ProviderResponse | undefined {
  if (isAwsTimeout(fields)) {
    return { kind: 'timeout' };
  }

  if (NETWORK_CODES.has(String(fields.code))) {
    return transient('network_error');
  }

  if (fields.$metadata === undefined) {
    return undefined;
  }

  return transient(isServerError(fields.$metadata.httpStatusCode) ? 'server_error' : 'unexpected_error');
}

/** Answers a throttled send: `rate_limited` until its `Retry-After`, else a `transient_error`. */
function throttled(
  headers: unknown,
  now: Date,
): ProviderResponse {
  const retryAt = retryAfter(
    headers,
    now,
  );

  if (retryAt === undefined) {
    return transient('throttled');
  }

  return {
    kind: 'rate_limited',
    retryAt,
  };
}

/** Reads the `Retry-After` of an answer's headers, in seconds or as a date, or `undefined` without a valid one. */
function retryAfter(
  headers: unknown,
  now: Date,
): Date | undefined {
  if (
    typeof headers !== 'object'
    || headers === null
  ) {
    return undefined;
  }

  const entry = Object.entries(headers).find(([header]) => header.toLowerCase() === RETRY_AFTER_HEADER);
  const value: unknown = entry?.[1];

  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();

  if (RETRY_AFTER_SECONDS_PATTERN.test(trimmed)) {
    return new Date(now.getTime() + Number(trimmed) * MS_PER_SECOND);
  }

  const date = Date.parse(trimmed);

  if (Number.isNaN(date)) {
    return undefined;
  }

  return new Date(Math.max(
    date,
    now.getTime(),
  ));
}

/** The service's `Reason` in snake case, or `undefined` when it gives none the gateway can read. */
function snakeCaseReason(reason: unknown): string | undefined {
  if (
    typeof reason !== 'string'
    || !SERVICE_REASON_PATTERN.test(reason)
  ) {
    return undefined;
  }

  return reason.toLowerCase();
}

/** A `transient_error` with `reason`. */
function transient(reason: string): ProviderResponse {
  return {
    kind: 'transient_error',
    reason,
  };
}
