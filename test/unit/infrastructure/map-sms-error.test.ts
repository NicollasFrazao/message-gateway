import {
  AccessDeniedException,
  ConflictException,
  InternalServerException,
  PinpointSMSVoiceV2ServiceException,
  ResourceNotFoundException,
  ServiceQuotaExceededException,
  ThrottlingException,
  ValidationException,
} from '@aws-sdk/client-pinpoint-sms-voice-v2';
import { describe, expect, it } from 'vitest';
import type { ProviderResponse } from '../../../src/application/ports.js';
import { mapSmsError } from '../../../src/infrastructure/providers/aws-sms-provider.js';

const NOW = new Date('2026-12-18T10:00:00.000Z');

/** The `$metadata` of an answer with `httpStatusCode`. */
function metadata(httpStatusCode: number): { httpStatusCode: number } {
  return { httpStatusCode };
}

/** A service error of the SDK's base class, named `name`, answered with `httpStatusCode`. */
function serviceError(
  name: string,
  httpStatusCode: number,
): PinpointSMSVoiceV2ServiceException {
  return new PinpointSMSVoiceV2ServiceException({
    name,
    message: name,
    $fault: httpStatusCode >= 500 ? 'server' : 'client',
    $metadata: metadata(httpStatusCode),
  });
}

/** A `ThrottlingException` whose answer carried `headers`, as the SDK attaches it in `$response`. */
function throttling(headers: Record<string, string> = {}): ThrottlingException {
  return Object.assign(
    new ThrottlingException({
      message: 'Rate exceeded.',
      $metadata: metadata(429),
    }),
    {
      $response: {
        statusCode: 429,
        headers,
      },
    },
  );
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

/** A `permanent_error` with `reason`. */
function permanent(reason: string): ProviderResponse {
  return {
    kind: 'permanent_error',
    reason,
  };
}

describe('mapSmsError', () => {
  it.each<[string, unknown, ProviderResponse]>([
    [
      'ThrottlingException with Retry-After in seconds is rate limited until then',
      throttling({ 'retry-after': '3' }),
      {
        kind: 'rate_limited',
        retryAt: new Date('2026-12-18T10:00:03.000Z'),
      },
    ],
    [
      'ThrottlingException with Retry-After as a date, in any case, is rate limited until that date',
      throttling({ 'Retry-After': 'Fri, 18 Dec 2026 10:00:07 GMT' }),
      {
        kind: 'rate_limited',
        retryAt: new Date('2026-12-18T10:00:07.000Z'),
      },
    ],
    [
      'ThrottlingException with Retry-After as a past date is rate limited until now',
      throttling({ 'retry-after': 'Fri, 18 Dec 2026 09:00:00 GMT' }),
      {
        kind: 'rate_limited',
        retryAt: NOW,
      },
    ],
    [
      'ThrottlingException without Retry-After is transient',
      throttling(),
      transient('throttled'),
    ],
    [
      'ThrottlingException with an unreadable Retry-After is transient',
      throttling({ 'retry-after': 'soon' }),
      transient('throttled'),
    ],
    [
      'ThrottlingException without an answer is transient',
      new ThrottlingException({
        message: 'Rate exceeded.',
        $metadata: metadata(429),
      }),
      transient('throttled'),
    ],
    [
      'ServiceQuotaExceededException is transient',
      new ServiceQuotaExceededException({
        message: 'Monthly spend limit reached.',
        $metadata: metadata(402),
        Reason: 'MONTHLY_SPEND_LIMIT_REACHED_FOR_TEXT',
      }),
      transient('service_quota_exceeded'),
    ],
    [
      'ValidationException is refused for good, with its Reason in snake case',
      new ValidationException({
        message: 'Invalid phone number.',
        $metadata: metadata(400),
        Reason: 'INVALID_PARAMETER',
      }),
      permanent('invalid_parameter'),
    ],
    [
      'ValidationException without a Reason is refused for good',
      new ValidationException({
        message: 'Invalid.',
        $metadata: metadata(400),
      }),
      permanent('validation_error'),
    ],
    [
      'ConflictException DESTINATION_PHONE_NUMBER_OPTED_OUT is refused for good',
      new ConflictException({
        message: 'The destination phone number is opted out.',
        $metadata: metadata(409),
        Reason: 'DESTINATION_PHONE_NUMBER_OPTED_OUT',
      }),
      permanent('destination_phone_number_opted_out'),
    ],
    [
      'ConflictException of another reason is refused for good, with its Reason in snake case',
      new ConflictException({
        message: 'The destination is not verified.',
        $metadata: metadata(409),
        Reason: 'DESTINATION_PHONE_NUMBER_NOT_VERIFIED',
      }),
      permanent('destination_phone_number_not_verified'),
    ],
    [
      'ConflictException without a Reason is refused for good',
      new ConflictException({
        message: 'Conflict.',
        $metadata: metadata(409),
      }),
      permanent('conflict'),
    ],
    [
      'ResourceNotFoundException, the origination identity, is refused for good',
      new ResourceNotFoundException({
        message: 'Phone number not found.',
        $metadata: metadata(404),
        ResourceType: 'phone-number',
      }),
      permanent('origination_identity_not_found'),
    ],
    [
      'AccessDeniedException is transient',
      new AccessDeniedException({
        message: 'Access denied.',
        $metadata: metadata(403),
      }),
      transient('access_denied'),
    ],
    [
      'InternalServerException is a server error',
      new InternalServerException({
        message: 'Internal failure.',
        $metadata: metadata(500),
      }),
      transient('server_error'),
    ],
    [
      'any other 5xx is a server error',
      serviceError(
        'ServiceUnavailable',
        503,
      ),
      transient('server_error'),
    ],
    [
      'a refused connection is a network error',
      plainError(
        'Error',
        { code: 'ECONNREFUSED' },
      ),
      transient('network_error'),
    ],
    [
      'a reset connection is a network error',
      plainError(
        'Error',
        { code: 'ECONNRESET' },
      ),
      transient('network_error'),
    ],
    [
      'an unresolved host is a network error',
      plainError(
        'Error',
        { code: 'ENOTFOUND' },
      ),
      transient('network_error'),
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
      transient('unexpected_error'),
    ],
  ])('%s', (
    _name,
    error,
    expected,
  ) => {
    expect(mapSmsError(
      error,
      NOW,
    )).toEqual(expected);
  });

  it.each<[string, unknown]>([
    [
      'an error with neither a known name, a network code nor the service\'s metadata',
      plainError('CredentialsProviderError'),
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
    expect(mapSmsError(
      error,
      NOW,
    )).toBeUndefined();
  });
});
