import { describe, expect, it } from 'vitest';
import {
  backoffDelayMs,
  classifyResult,
  decideAfterAttempt,
  isExpired,
  type ProviderResult,
  type RetryPolicy,
} from '../../../src/domain/retry-policy.js';

const policy: RetryPolicy = {
  baseDelayMs: 1_000,
  maxDelayMs: 60_000,
  maxAttempts: 5,
};

const NOW = new Date('2026-12-06T10:00:00.000Z');

const later = (milliseconds: number): Date => new Date(NOW.getTime() + milliseconds);

/** The largest number below 1, the top of what `Math.random` returns. */
const ALMOST_ONE = 1 - Number.EPSILON;

const transient: ProviderResult = {
  kind: 'transient_error',
  reason: 'busy',
};

describe('classifyResult', () => {
  it.each([
    [
      {
        kind: 'accepted',
        providerMessageId: 'sms-a_1',
      },
      'accepted',
    ],
    [
      {
        kind: 'transient_error',
        reason: 'busy',
      },
      'retryable',
    ],
    [
      { kind: 'timeout' },
      'retryable',
    ],
    [
      {
        kind: 'permanent_error',
        reason: 'unknown number',
      },
      'permanent',
    ],
  ] as const)('classifies %j as %s', (
    result,
    expected,
  ) => {
    expect(classifyResult(result)).toBe(expected);
  });
});

describe('backoffDelayMs', () => {
  it('is 0 when the random source gives 0', () => {
    expect(backoffDelayMs(
      policy,
      1,
      () => 0,
    )).toBe(0);

    expect(backoffDelayMs(
      policy,
      10,
      () => 0,
    )).toBe(0);
  });

  it.each([
    [
      1,
      1_000,
    ],
    [
      2,
      2_000,
    ],
    [
      3,
      4_000,
    ],
    [
      6,
      32_000,
    ],
    [
      7,
      60_000,
    ],
    [
      50,
      60_000,
    ],
  ])('after attempt %i, stays below a cap of %i ms', (
    attempt,
    cap,
  ) => {
    expect(backoffDelayMs(
      policy,
      attempt,
      () => ALMOST_ONE,
    )).toBe(cap - 1);
  });

  it('draws uniformly between 0 and the cap', () => {
    expect(backoffDelayMs(
      policy,
      3,
      () => 0.5,
    )).toBe(2_000);

    expect(backoffDelayMs(
      policy,
      3,
      () => 0.25,
    )).toBe(1_000);
  });

  it('stays within its bounds for any random value', () => {
    for (let draw = 0; draw < 1; draw += 0.01) {
      const delay = backoffDelayMs(
        policy,
        4,
        () => draw,
      );

      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThan(8_000);
    }
  });
});

describe('isExpired', () => {
  it('is expired at and after the deadline only', () => {
    expect(isExpired(
      later(1),
      NOW,
    )).toBe(false);

    expect(isExpired(
      NOW,
      NOW,
    )).toBe(true);

    expect(isExpired(
      later(-1),
      NOW,
    )).toBe(true);
  });
});

describe('decideAfterAttempt', () => {
  const base = {
    policy,
    attempt: 1,
    now: NOW,
    expiresAt: later(3_600_000),
    random: () => 0.5,
  };

  it('completes an accepted attempt with the provider message id', () => {
    expect(decideAfterAttempt({
      ...base,
      result: {
        kind: 'accepted',
        providerMessageId: 'sms-a_1',
      },
    })).toEqual({
      action: 'complete',
      providerMessageId: 'sms-a_1',
    });
  });

  it('fails a permanent error without retrying', () => {
    expect(decideAfterAttempt({
      ...base,
      result: {
        kind: 'permanent_error',
        reason: 'blocked',
      },
    })).toEqual({
      action: 'fail',
      reason: 'permanent_error',
    });
  });

  it('retries a transient error and a timeout after the backoff', () => {
    expect(decideAfterAttempt({
      ...base,
      result: transient,
    })).toEqual({
      action: 'retry',
      at: later(500),
    });

    expect(decideAfterAttempt({
      ...base,
      attempt: 2,
      result: { kind: 'timeout' },
    })).toEqual({
      action: 'retry',
      at: later(1_000),
    });
  });

  it('fails once the attempts are exhausted', () => {
    expect(decideAfterAttempt({
      ...base,
      attempt: 4,
      result: transient,
    }).action).toBe('retry');

    expect(decideAfterAttempt({
      ...base,
      attempt: 5,
      result: transient,
    })).toEqual({
      action: 'fail',
      reason: 'attempts_exhausted',
    });
  });

  it('fails as expired when the retry would land at or after the deadline', () => {
    expect(decideAfterAttempt({
      ...base,
      expiresAt: later(501),
      result: transient,
    }).action).toBe('retry');

    expect(decideAfterAttempt({
      ...base,
      expiresAt: later(500),
      result: transient,
    })).toEqual({
      action: 'fail',
      reason: 'expired',
    });
  });

  it('fails as expired when the deadline has already passed', () => {
    expect(decideAfterAttempt({
      ...base,
      expiresAt: later(-1),
      random: () => 0,
      result: transient,
    })).toEqual({
      action: 'fail',
      reason: 'expired',
    });
  });
});
