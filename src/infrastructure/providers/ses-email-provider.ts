import {
  type SendEmailCommandOutput,
  type SendEmailRequest,
  SendEmailCommand,
  SESv2Client,
} from '@aws-sdk/client-sesv2';
import type {
  Clock,
  Provider,
  ProviderRequest,
  ProviderResponse,
} from '../../application/ports.js';
import type { EmailContent } from '../../domain/content.js';
import type { ProviderIdempotencyStore, ProviderSendKey } from '../provider-idempotency-store.js';
import { IdempotentSend } from './idempotent-send.js';

/** How long after a `TooManyRequestsException` the provider is asked again. */
const SES_RATE_LIMIT_BACKOFF_MS = 1000;
/**
 * What a claim holds beyond the request timeout, so a call still running when its timeout fires has
 * ended before another worker may take the claim over.
 */
const SES_CLAIM_MARGIN_MS = 5000;
/** The lowest HTTP status of a server fault. */
const HTTP_SERVER_ERROR = 500;
/** The reason a provider gives for a message of a channel it does not deliver. */
const UNSUPPORTED_CHANNEL = 'unsupported_channel';
/** The reason of an answer without the `MessageId` an accepted send carries. */
const MISSING_MESSAGE_ID = 'ses_missing_message_id';
/** The charset of every part of the e-mail. */
const UTF_8 = 'UTF-8';

/**
 * The SES errors refused for good, and the account-level faults answered `transient_error`, so the
 * breaker opens and the route fails over, by error name.
 */
const SES_ERROR_ANSWERS: ReadonlyMap<string, ProviderResponse> = new Map<string, ProviderResponse>([
  [
    'MessageRejected',
    {
      kind: 'permanent_error',
      reason: 'ses_message_rejected',
    },
  ],
  [
    'BadRequestException',
    {
      kind: 'permanent_error',
      reason: 'ses_bad_request',
    },
  ],
  [
    'LimitExceededException',
    transient('ses_limit_exceeded'),
  ],
  [
    'AccountSuspendedException',
    transient('ses_account_suspended'),
  ],
  [
    'SendingPausedException',
    transient('ses_sending_paused'),
  ],
  [
    'MailFromDomainNotVerifiedException',
    transient('ses_mail_from_domain_not_verified'),
  ],
  [
    'NotFoundException',
    transient('ses_configuration_set_not_found'),
  ],
  ...[
    'AccessDeniedException',
    'UnrecognizedClientException',
    'InvalidClientTokenId',
    'ExpiredTokenException',
    'CredentialsProviderError',
  ].map((name): [string, ProviderResponse] => [
    name,
    transient('ses_credentials_rejected'),
  ]),
]);

/** The error names of a call that ran out of time, its outcome unknown. */
const TIMEOUT_NAMES: ReadonlySet<string> = new Set([
  'TimeoutError',
  'RequestTimeout',
  'AbortError',
]);

/** The socket error codes of a call that ran out of time. */
const TIMEOUT_CODES: ReadonlySet<string> = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
]);

/** The one call of the SES client a {@link SesEmailProvider} makes, so a test can stub it. */
export interface SesSendClient {
  /**
   * Sends one e-mail.
   *
   * @throws Whatever the SDK throws: a service exception, a timeout or a network error.
   */
  send(command: SendEmailCommand): Promise<SendEmailCommandOutput>;
}

/** The settings an SES client is built with. */
export interface SesClientSettings {
  /** The AWS region of the SES endpoint, such as `eu-west-1`. */
  readonly region: string;
  /** How long, in milliseconds, a connection and a request may each take before the call times out. */
  readonly timeoutMs: number;
}

/**
 * Builds the SES client a {@link SesEmailProvider} sends through.
 *
 * @remarks
 * The SDK's own retries are off (`maxAttempts: 1`): delivery's retry policy and the breakers own the
 * retries. A connection or a request past `timeoutMs` fails the call with a `TimeoutError`, which
 * {@link mapSesError} answers `timeout`. No credentials are passed, so the SDK takes them from its default chain only (the
 * environment, the shared files, the instance or task role); the gateway never holds AWS keys. Nothing
 * reaches AWS until the first send.
 */
export function createSesClient(settings: SesClientSettings): SesSendClient {
  return new SESv2Client({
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

/** What a {@link SesEmailProvider} sends as, and what it runs on. */
export interface SesEmailProviderOptions {
  /** The configured name of the provider. */
  readonly name: string;
  /** The verified address the e-mails are sent from. */
  readonly fromAddress: string;
  /** The SES configuration set the sends name, or `null` for none. */
  readonly configurationSet: string | null;
  /** The SES client, built by {@link createSesClient} or stubbed. */
  readonly client: SesSendClient;
  /** The request timeout, in milliseconds, the client was built with; the claims outlast it. */
  readonly timeoutMs: number;
  /** The record of the sends, shared by every worker. */
  readonly store: ProviderIdempotencyStore;
  /** What the claims and the rate limit backoff are timed on. */
  readonly clock: Clock;
  /** Hears a settle or a release that threw after SES answered. */
  readonly onStoreError: (
    error: unknown,
    key: ProviderSendKey,
  ) => void;
}

/**
 * Delivers e-mail through Amazon SES, with the API v2 `SendEmail`.
 *
 * @remarks
 * `SendEmail` takes no idempotency token, so each send goes through an {@link IdempotentSend} over
 * the provider idempotency store: a key SES accepted or refused for good is never sent again, by this
 * worker or another. Each claim holds for the request timeout plus a margin. The `MessageId` SES
 * answers is the provider message id. SES errors become answers through {@link mapSesError}; an
 * error it does not map, such as a refused connection, is rethrown.
 */
export class SesEmailProvider implements Provider {
  /** {@inheritDoc Provider.name} */
  readonly name: string;

  /** {@inheritDoc Provider.channel} */
  readonly channel = 'email';

  readonly #options: SesEmailProviderOptions;

  readonly #sends: IdempotentSend;

  constructor(options: SesEmailProviderOptions) {
    this.name = options.name;
    this.#options = options;

    this.#sends = new IdempotentSend({
      store: options.store,
      provider: options.name,
      clock: options.clock,
      claimTtlMs: options.timeoutMs + SES_CLAIM_MARGIN_MS,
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
    let output: SendEmailCommandOutput;

    try {
      output = await this.#options.client.send(new SendEmailCommand(this.#input(request)));
    } catch (error) {
      const response = mapSesError(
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

  #input(request: ProviderRequest): SendEmailRequest {
    // The channel was checked, so the content is an e-mail's.
    const content = request.content as EmailContent;

    return {
      FromEmailAddress: this.#options.fromAddress,
      Destination: { ToAddresses: [request.recipient] },
      Content: {
        Simple: {
          Subject: utf8(content.subject),
          Body: {
            Text: utf8(content.text),
            ...(content.html === null ? {} : { Html: utf8(content.html) }),
          },
        },
      },
      ...(this.#options.configurationSet === null ? {} : { ConfigurationSetName: this.#options.configurationSet }),
    };
  }
}

/**
 * Maps an error the SES client threw to the provider's answer, or `undefined` for one the caller
 * rethrows.
 *
 * @remarks
 * A message SES refuses for good is a `permanent_error`; throttling is `rate_limited` for one second.
 * Faults of the account (quota, suspension, paused sending, an unverified domain, a missing
 * configuration set, rejected credentials) and server errors are `transient_error`, so the breaker
 * opens and the route fails over. A timeout is a `timeout`: SES may have sent. Any other service
 * error is a `transient_error` too, as an unknown answer never fails a message for good. An error
 * without the service's `$metadata`, such as a refused connection, is not mapped.
 *
 * @param error - What the client threw.
 * @param now - When it threw, the start of the rate limit backoff.
 */
export function mapSesError(
  error: unknown,
  now: Date,
): ProviderResponse | undefined {
  if (
    typeof error !== 'object'
    || error === null
  ) {
    return undefined;
  }

  const {
    name,
    code,
    $metadata: metadata,
  } = error as {
    name?: unknown;
    code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };

  if (name === 'TooManyRequestsException') {
    return {
      kind: 'rate_limited',
      retryAt: new Date(now.getTime() + SES_RATE_LIMIT_BACKOFF_MS),
    };
  }

  const named = typeof name === 'string' ? SES_ERROR_ANSWERS.get(name) : undefined;

  if (named !== undefined) {
    return named;
  }

  if (
    TIMEOUT_NAMES.has(String(name))
    || TIMEOUT_CODES.has(String(code))
  ) {
    return { kind: 'timeout' };
  }

  if (metadata === undefined) {
    return undefined;
  }

  return transient(isServerError(metadata.httpStatusCode) ? 'ses_server_error' : 'ses_unexpected_error');
}

/** Whether an HTTP status says the service failed rather than the request. */
function isServerError(status: unknown): boolean {
  return typeof status === 'number' && status >= HTTP_SERVER_ERROR;
}

/** A `transient_error` with `reason`. */
function transient(reason: string): ProviderResponse {
  return {
    kind: 'transient_error',
    reason,
  };
}

/** A part of the e-mail in UTF-8. */
function utf8(data: string): {
  Data: string;
  Charset: string;
} {
  return {
    Data: data,
    Charset: UTF_8,
  };
}
