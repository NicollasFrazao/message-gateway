import { describe, expect, it } from 'vitest';
import type { RetryPolicy } from '../../../src/domain/retry-policy.js';
import {
  decideAfterWebhookAttempt,
  parseRetryAfterMs,
  WEBHOOK_DELIVERY_DEADLINE_MS,
  type WebhookAttemptOutcome,
  type WebhookAttemptResult,
  manualAttemptRenewal,
  webhookDeliveryDeadline,
} from '../../../src/domain/webhook-delivery.js';

const POLICY: RetryPolicy = {
  baseDelayMs: 1000,
  maxDelayMs: 3_600_000,
  maxAttempts: 10,
};

const NOW = new Date('2026-12-16T10:00:00.000Z');
const CREATED_AT = new Date('2026-12-16T09:00:00.000Z');

/** The outcome of attempt `attempt` ending as `result` at {@link NOW}, with a random that always draws one half. */
function outcome(
  result: WebhookAttemptResult,
  overrides: Partial<WebhookAttemptOutcome> = {},
): WebhookAttemptOutcome {
  return {
    policy: POLICY,
    result,
    attempt: 1,
    now: NOW,
    deadline: webhookDeliveryDeadline(CREATED_AT),
    random: () => 0.5,
    ...overrides,
  };
}

/** A response with `statusCode` and no `Retry-After`. */
function response(
  statusCode: number,
  retryAfter: string | null = null,
): WebhookAttemptResult {
  return {
    kind: 'response',
    statusCode,
    retryAfter,
  };
}

describe('webhookDeliveryDeadline', () => {
  it('is 24 hours after the delivery was written', () => {
    expect(WEBHOOK_DELIVERY_DEADLINE_MS).toBe(86_400_000);
    expect(webhookDeliveryDeadline(CREATED_AT)).toEqual(new Date('2026-12-17T09:00:00.000Z'));
  });
});

describe('manualAttemptRenewal', () => {
  it('allows one attempt more than those made, until 24 hours after the renewal', () => {
    expect(manualAttemptRenewal(
      10,
      new Date('2026-12-18T12:00:00.000Z'),
    )).toEqual({
      attemptLimit: 11,
      deadline: new Date('2026-12-19T12:00:00.000Z'),
    });
  });

  it('allows a first attempt to a delivery never posted', () => {
    expect(manualAttemptRenewal(
      0,
      CREATED_AT,
    )).toEqual({
      attemptLimit: 1,
      deadline: webhookDeliveryDeadline(CREATED_AT),
    });
  });
});

describe('decideAfterWebhookAttempt classification', () => {
  it.each([
    200,
    201,
    204,
    299,
  ])('delivers on a %i', (statusCode) => {
    expect(decideAfterWebhookAttempt(outcome(response(statusCode)))).toEqual({
      action: 'delivered',
      statusCode,
      attemptReason: null,
    });
  });

  it.each([
    408,
    429,
    500,
    502,
    503,
    504,
    599,
  ])('retries a %i after backoff with full jitter', (statusCode) => {
    expect(decideAfterWebhookAttempt(outcome(
      response(statusCode),
      { attempt: 3 },
    ))).toEqual({
      action: 'retry',
      // The cap after attempt 3 is 1000 × 2² = 4000 ms; half of it is drawn.
      at: new Date(NOW.getTime() + 2000),
      statusCode,
      attemptReason: `http_${statusCode}`,
    });
  });

  it('retries a timeout without a status code', () => {
    expect(decideAfterWebhookAttempt(outcome({ kind: 'timeout' }))).toEqual({
      action: 'retry',
      at: new Date(NOW.getTime() + 500),
      statusCode: null,
      attemptReason: 'timeout',
    });
  });

  it('retries a connection error without a status code', () => {
    expect(decideAfterWebhookAttempt(outcome({
      kind: 'connection_error',
      reason: 'ECONNREFUSED',
    }))).toEqual({
      action: 'retry',
      at: new Date(NOW.getTime() + 500),
      statusCode: null,
      attemptReason: 'connection_error',
    });
  });

  it.each([
    100,
    199,
    300,
    301,
    302,
    304,
    400,
    401,
    403,
    404,
    409,
    410,
    422,
    499,
    600,
  ])('fails a %i at once', (statusCode) => {
    expect(decideAfterWebhookAttempt(outcome(response(
      statusCode,
      '1',
    )))).toEqual({
      action: 'failed',
      reason: `http_${statusCode}`,
      statusCode,
      attemptReason: `http_${statusCode}`,
    });
  });

  it('fails a blocked address at once', () => {
    expect(decideAfterWebhookAttempt(outcome({ kind: 'blocked_address' }))).toEqual({
      action: 'failed',
      reason: 'blocked_address',
      statusCode: null,
      attemptReason: 'blocked_address',
    });
  });
});

describe('decideAfterWebhookAttempt limits', () => {
  it('retries the attempt before the maximum and fails the maximum as attempts_exhausted, keeping the last status code', () => {
    expect(decideAfterWebhookAttempt(outcome(
      response(503),
      { attempt: 9 },
    )).action).toBe('retry');

    expect(decideAfterWebhookAttempt(outcome(
      response(503),
      { attempt: 10 },
    ))).toEqual({
      action: 'failed',
      reason: 'attempts_exhausted',
      statusCode: 503,
      attemptReason: 'http_503',
    });
  });

  it('fails a timeout at the maximum with no status code', () => {
    expect(decideAfterWebhookAttempt(outcome(
      { kind: 'timeout' },
      { attempt: 10 },
    ))).toEqual({
      action: 'failed',
      reason: 'attempts_exhausted',
      statusCode: null,
      attemptReason: 'timeout',
    });
  });

  it('delivers a 2xx even at the maximum', () => {
    expect(decideAfterWebhookAttempt(outcome(
      response(200),
      { attempt: 10 },
    )).action).toBe('delivered');
  });

  it('fails as expired when the backoff would land at or after the deadline', () => {
    const deadline = new Date(NOW.getTime() + 999);

    expect(decideAfterWebhookAttempt(outcome(
      response(500),
      {
        deadline,
        random: () => 0.999,
      },
    ))).toEqual({
      action: 'failed',
      reason: 'expired',
      statusCode: 500,
      attemptReason: 'http_500',
    });

    expect(decideAfterWebhookAttempt(outcome(
      response(500),
      {
        deadline,
        random: () => 0.5,
      },
    )).action).toBe('retry');
  });

  it('caps the backoff at maxDelayMs', () => {
    expect(decideAfterWebhookAttempt(outcome(
      response(503),
      {
        attempt: 9,
        random: () => 0.5,
        policy: {
          ...POLICY,
          maxDelayMs: 10_000,
        },
      },
    ))).toMatchObject({ at: new Date(NOW.getTime() + 5000) });
  });
});

describe('decideAfterWebhookAttempt Retry-After', () => {
  it('honours delta seconds over backoff', () => {
    expect(decideAfterWebhookAttempt(outcome(response(
      429,
      '120',
    )))).toEqual({
      action: 'retry',
      at: new Date(NOW.getTime() + 120_000),
      statusCode: 429,
      attemptReason: 'http_429',
    });
  });

  it('honours an HTTP date relative to now', () => {
    expect(decideAfterWebhookAttempt(outcome(response(
      503,
      'Wed, 16 Dec 2026 10:05:00 GMT',
    )))).toMatchObject({
      action: 'retry',
      at: new Date('2026-12-16T10:05:00.000Z'),
    });
  });

  it('retries at once for an HTTP date already past', () => {
    expect(decideAfterWebhookAttempt(outcome(response(
      503,
      'Wed, 16 Dec 2026 09:00:00 GMT',
    )))).toMatchObject({
      action: 'retry',
      at: NOW,
    });
  });

  it('fails as expired when Retry-After asks past the deadline, in seconds or as a date', () => {
    const deadline = webhookDeliveryDeadline(CREATED_AT);
    const secondsPast = String((deadline.getTime() - NOW.getTime()) / 1000);

    expect(decideAfterWebhookAttempt(outcome(response(
      503,
      secondsPast,
    )))).toMatchObject({
      action: 'failed',
      reason: 'expired',
      statusCode: 503,
    });

    expect(decideAfterWebhookAttempt(outcome(response(
      429,
      'Thu, 17 Dec 2026 09:00:01 GMT',
    )))).toMatchObject({
      action: 'failed',
      reason: 'expired',
      statusCode: 429,
    });
  });

  it.each([
    '',
    'soon',
    '-5',
    '1.5',
    '2026-12-16T10:05:00Z',
    'Wednesday, 16-Dec-26 10:05:00 GMT',
    'Wed, 16 Foo 2026 10:05:00 GMT',
  ])('falls back to backoff when Retry-After is %j', (retryAfter) => {
    expect(decideAfterWebhookAttempt(outcome(response(
      503,
      retryAfter,
    )))).toMatchObject({
      action: 'retry',
      at: new Date(NOW.getTime() + 500),
    });
  });

  it('stops at the maximum whatever Retry-After asks', () => {
    expect(decideAfterWebhookAttempt(outcome(
      response(
        503,
        '1',
      ),
      { attempt: 10 },
    ))).toMatchObject({
      action: 'failed',
      reason: 'attempts_exhausted',
    });
  });
});

describe('parseRetryAfterMs', () => {
  it.each([
    [
      '0',
      0,
    ],
    [
      '30',
      30_000,
    ],
    [
      ' 30 ',
      30_000,
    ],
    [
      'Wed, 16 Dec 2026 10:00:30 GMT',
      30_000,
    ],
    [
      'Wed, 16 Dec 2026 09:59:00 GMT',
      0,
    ],
  ])('reads %j as %i ms', (
    value,
    expected,
  ) => {
    expect(parseRetryAfterMs(
      value,
      NOW,
    )).toBe(expected);
  });

  it.each([
    '',
    'abc',
    '-1',
    '1e3',
    '9'.repeat(30),
    'Wed, 16 Dec 2026 10:00:30 UTC',
    'Wed, 16 Xyz 2026 10:00:30 GMT',
  ])('refuses %j', (value) => {
    expect(parseRetryAfterMs(
      value,
      NOW,
    )).toBeNull();
  });
});
