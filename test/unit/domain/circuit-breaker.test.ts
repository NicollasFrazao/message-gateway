import { describe, expect, it } from 'vitest';
import { CircuitBreaker, type CircuitBreakerSettings } from '../../../src/domain/circuit-breaker.js';

const settings: CircuitBreakerSettings = {
  failureThreshold: 3,
  windowMs: 10_000,
  cooldownMs: 30_000,
};

const at = (milliseconds: number): Date => new Date(Date.UTC(
  2026,
  11,
  6,
) + milliseconds);

/** A breaker opened at `at(2_000)` by three failures in a row. */
function openedBreaker(): CircuitBreaker {
  return CircuitBreaker.closed(settings)
    .recordFailure(at(0))
    .recordFailure(at(1_000))
    .recordFailure(at(2_000));
}

describe('CircuitBreaker', () => {
  it('starts closed and lets calls through', () => {
    const breaker = CircuitBreaker.closed(settings);

    expect(breaker.stateAt(at(0))).toBe('closed');
    expect(breaker.allowsCall(at(0))).toBe(true);
    expect(breaker.settings).toEqual(settings);
  });

  it('stays closed below the failure threshold', () => {
    const breaker = CircuitBreaker.closed(settings)
      .recordFailure(at(0))
      .recordFailure(at(1_000));

    expect(breaker.stateAt(at(1_000))).toBe('closed');
  });

  it('opens when the threshold is reached within the window', () => {
    const breaker = openedBreaker();

    expect(breaker.stateAt(at(2_000))).toBe('open');
    expect(breaker.allowsCall(at(2_000))).toBe(false);
  });

  it('forgets failures older than the window', () => {
    const breaker = CircuitBreaker.closed(settings)
      .recordFailure(at(0))
      .recordFailure(at(5_000))
      .recordFailure(at(10_000));

    expect(breaker.stateAt(at(10_000))).toBe('closed');
    expect(breaker.recordFailure(at(11_000)).stateAt(at(11_000))).toBe('open');
  });

  it('keeps counting failures across a success while closed', () => {
    const breaker = CircuitBreaker.closed(settings)
      .recordFailure(at(0))
      .recordFailure(at(1_000))
      .recordSuccess(at(1_500))
      .recordFailure(at(2_000));

    expect(breaker.stateAt(at(2_000))).toBe('open');
  });

  it('turns half-open once the cooldown has passed, and not before', () => {
    const breaker = openedBreaker();

    expect(breaker.stateAt(at(31_999))).toBe('open');
    expect(breaker.stateAt(at(32_000))).toBe('half_open');
    expect(breaker.allowsCall(at(32_000))).toBe(true);
  });

  it('closes on a successful probe while half-open, with no failures remembered', () => {
    const closed = openedBreaker().recordSuccess(at(32_000));

    expect(closed.stateAt(at(32_000))).toBe('closed');
    expect(closed.recordFailure(at(33_000)).stateAt(at(33_000))).toBe('closed');
  });

  it('opens again on a failed probe while half-open, for a full cooldown', () => {
    const reopened = openedBreaker().recordFailure(at(32_000));

    expect(reopened.stateAt(at(32_000))).toBe('open');
    expect(reopened.stateAt(at(61_999))).toBe('open');
    expect(reopened.stateAt(at(62_000))).toBe('half_open');
  });

  it('ignores a late outcome while open', () => {
    const breaker = openedBreaker();

    expect(breaker.recordSuccess(at(3_000))).toBe(breaker);
    expect(breaker.recordFailure(at(3_000))).toBe(breaker);
  });

  it('goes through the whole cycle', () => {
    let breaker = CircuitBreaker.closed(settings);
    const states: string[] = [];

    for (const failedAt of [
      0,
      1_000,
      2_000,
    ]) {
      breaker = breaker.recordFailure(at(failedAt));
    }

    states.push(breaker.stateAt(at(2_000)));
    states.push(breaker.stateAt(at(32_000)));
    breaker = breaker.recordFailure(at(32_000));
    states.push(breaker.stateAt(at(32_000)));
    states.push(breaker.stateAt(at(62_000)));
    breaker = breaker.recordSuccess(at(62_000));
    states.push(breaker.stateAt(at(62_000)));

    expect(states).toEqual([
      'open',
      'half_open',
      'open',
      'half_open',
      'closed',
    ]);
  });

  it('never changes the breaker it is called on', () => {
    const breaker = CircuitBreaker.closed(settings);

    breaker.recordFailure(at(0));
    breaker.recordFailure(at(0));
    breaker.recordFailure(at(0));

    expect(breaker.stateAt(at(0))).toBe('closed');
  });

  it('says when the cooldown ends, and nothing while closed', () => {
    expect(CircuitBreaker.closed(settings).cooldownEndsAt()).toBeNull();
    expect(openedBreaker().cooldownEndsAt()).toEqual(at(32_000));
  });

  it('rebuilds a breaker from the memory a store kept', () => {
    const open = CircuitBreaker.restore(
      settings,
      {
        kind: 'open',
        openedAt: at(2_000).getTime(),
      },
    );

    const closed = CircuitBreaker.restore(
      settings,
      {
        kind: 'closed',
        failuresAt: [
          at(0).getTime(),
          at(1_000).getTime(),
        ],
      },
    );

    expect(open.stateAt(at(31_999))).toBe('open');
    expect(open.stateAt(at(32_000))).toBe('half_open');
    expect(closed.stateAt(at(1_000))).toBe('closed');
    expect(closed.recordFailure(at(2_000)).stateAt(at(2_000))).toBe('open');
  });
});
