import {
  AccountSuspendedException,
  BadRequestException,
  InternalServiceErrorException,
  LimitExceededException,
  MailFromDomainNotVerifiedException,
  MessageRejected,
  NotFoundException,
  SendingPausedException,
  SESv2ServiceException,
  TooManyRequestsException,
} from '@aws-sdk/client-sesv2';
import { describe, expect, it } from 'vitest';
import type { ProviderResponse } from '../../../src/application/ports.js';
import { mapSesError } from '../../../src/infrastructure/providers/ses-email-provider.js';

const NOW = new Date('2026-12-18T10:00:00.000Z');

/** The `$metadata` of an answer with `httpStatusCode`. */
function metadata(httpStatusCode: number): { httpStatusCode: number } {
  return { httpStatusCode };
}

/** A service error of the SDK's base class, named `name`, answered with `httpStatusCode`. */
function serviceError(
  name: string,
  httpStatusCode: number,
): SESv2ServiceException {
  return new SESv2ServiceException({
    name,
    message: name,
    $fault: httpStatusCode >= 500 ? 'server' : 'client',
    $metadata: metadata(httpStatusCode),
  });
}

/** An `Error` named `name`, with `extra` own properties. */
function plainError(
  name: string,
  extra: Record<string, unknown> = {},
): Error {
  return Object.assign(
    new Error(name),
    {
      name,
      ...extra,
    },
  );
}

/** A `transient_error` with `reason`. */
function transient(reason: string): ProviderResponse {
  return {
    kind: 'transient_error',
    reason,
  };
}

describe('mapSesError', () => {
  it.each<[string, unknown, ProviderResponse]>([
    [
      'MessageRejected is refused for good',
      new MessageRejected({
        message: 'Email address is not verified.',
        $metadata: metadata(400),
      }),
      {
        kind: 'permanent_error',
        reason: 'ses_message_rejected',
      },
    ],
    [
      'BadRequestException is refused for good',
      new BadRequestException({
        message: 'Invalid destination.',
        $metadata: metadata(400),
      }),
      {
        kind: 'permanent_error',
        reason: 'ses_bad_request',
      },
    ],
    [
      'TooManyRequestsException is rate limited for one second',
      new TooManyRequestsException({
        message: 'Maximum sending rate exceeded.',
        $metadata: metadata(429),
      }),
      {
        kind: 'rate_limited',
        retryAt: new Date('2026-12-18T10:00:01.000Z'),
      },
    ],
    [
      'LimitExceededException, the account quota, is transient',
      new LimitExceededException({
        message: 'Daily quota exceeded.',
        $metadata: metadata(400),
      }),
      transient('ses_limit_exceeded'),
    ],
    [
      'AccountSuspendedException is transient, at account level',
      new AccountSuspendedException({
        message: 'Account suspended.',
        $metadata: metadata(400),
      }),
      transient('ses_account_suspended'),
    ],
    [
      'SendingPausedException is transient, at account level',
      new SendingPausedException({
        message: 'Sending paused.',
        $metadata: metadata(400),
      }),
      transient('ses_sending_paused'),
    ],
    [
      'MailFromDomainNotVerifiedException is transient, at account level',
      new MailFromDomainNotVerifiedException({
        message: 'MAIL FROM domain not verified.',
        $metadata: metadata(400),
      }),
      transient('ses_mail_from_domain_not_verified'),
    ],
    [
      'NotFoundException, a missing configuration set, is transient',
      new NotFoundException({
        message: 'Configuration set does not exist.',
        $metadata: metadata(404),
      }),
      transient('ses_configuration_set_not_found'),
    ],
    [
      'AccessDeniedException is transient, credentials rejected',
      serviceError(
        'AccessDeniedException',
        403,
      ),
      transient('ses_credentials_rejected'),
    ],
    [
      'UnrecognizedClientException is transient, credentials rejected',
      serviceError(
        'UnrecognizedClientException',
        403,
      ),
      transient('ses_credentials_rejected'),
    ],
    [
      'InvalidClientTokenId is transient, credentials rejected',
      serviceError(
        'InvalidClientTokenId',
        403,
      ),
      transient('ses_credentials_rejected'),
    ],
    [
      'ExpiredTokenException is transient, credentials rejected',
      serviceError(
        'ExpiredTokenException',
        400,
      ),
      transient('ses_credentials_rejected'),
    ],
    [
      'CredentialsProviderError, no credentials in the default chain, is transient',
      plainError('CredentialsProviderError'),
      transient('ses_credentials_rejected'),
    ],
    [
      'InternalServiceErrorException, a 500, is a server error',
      new InternalServiceErrorException({
        message: 'Internal failure.',
        $metadata: metadata(500),
      }),
      transient('ses_server_error'),
    ],
    [
      'InternalFailure, a 500, is a server error',
      serviceError(
        'InternalFailure',
        500,
      ),
      transient('ses_server_error'),
    ],
    [
      'ServiceUnavailable, a 503, is a server error',
      serviceError(
        'ServiceUnavailable',
        503,
      ),
      transient('ses_server_error'),
    ],
    [
      'TimeoutError, the request timeout, is a timeout',
      plainError(
        'TimeoutError',
        { code: 'ETIMEDOUT' },
      ),
      { kind: 'timeout' },
    ],
    [
      'RequestTimeout is a timeout',
      serviceError(
        'RequestTimeout',
        408,
      ),
      { kind: 'timeout' },
    ],
    [
      'AbortError is a timeout',
      plainError('AbortError'),
      { kind: 'timeout' },
    ],
    [
      'a socket timeout code is a timeout',
      plainError(
        'Error',
        { code: 'ESOCKETTIMEDOUT' },
      ),
      { kind: 'timeout' },
    ],
    [
      'any other service error is transient, never final',
      serviceError(
        'SomethingNewException',
        400,
      ),
      transient('ses_unexpected_error'),
    ],
    [
      'a service error without a status is transient, never final',
      Object.assign(
        plainError('Odd'),
        { $metadata: {} },
      ),
      transient('ses_unexpected_error'),
    ],
  ])('%s', (
    _name,
    error,
    expected,
  ) => {
    expect(mapSesError(
      error,
      NOW,
    )).toEqual(expected);
  });

  it.each<[string, unknown]>([
    [
      'a refused connection',
      plainError(
        'Error',
        { code: 'ECONNREFUSED' },
      ),
    ],
    [
      'a thrown string',
      'boom',
    ],
    [
      'null',
      null,
    ],
  ])('leaves %s unmapped, for the caller to rethrow', (
    _name,
    error,
  ) => {
    expect(mapSesError(
      error,
      NOW,
    )).toBeUndefined();
  });
});
