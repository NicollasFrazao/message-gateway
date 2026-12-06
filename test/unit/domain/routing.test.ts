import { describe, expect, it } from 'vitest';
import { CircuitBreaker } from '../../../src/domain/circuit-breaker.js';
import { InvalidRoutePlanError } from '../../../src/domain/errors.js';
import { createRoutePlan, nextProvider } from '../../../src/domain/routing.js';

const NOW = new Date('2026-12-06T10:00:00.000Z');

const settings = {
  failureThreshold: 1,
  windowMs: 10_000,
  cooldownMs: 30_000,
};

const open = CircuitBreaker.closed(settings).recordFailure(NOW);
const closed = CircuitBreaker.closed(settings);

const plan = createRoutePlan(
  'sms',
  [
    'sms-a',
    'sms-b',
    'sms-c',
  ],
);

describe('createRoutePlan', () => {
  it('keeps the providers in order', () => {
    expect(plan).toEqual({
      channel: 'sms',
      providers: [
        'sms-a',
        'sms-b',
        'sms-c',
      ],
    });
  });

  it('refuses a plan with no provider', () => {
    expect(() => createRoutePlan(
      'email',
      [],
    )).toThrow(InvalidRoutePlanError);
  });

  it('refuses a provider listed twice', () => {
    expect(() => createRoutePlan(
      'email',
      [
        'mail-a',
        'mail-a',
      ],
    )).toThrow(/lists a provider twice/);
  });
});

describe('nextProvider', () => {
  it('picks the first provider for the first attempt', () => {
    expect(nextProvider(
      plan,
      [],
      new Map(),
      NOW,
    )).toEqual({
      kind: 'provider',
      provider: 'sms-a',
    });
  });

  it('treats a provider with no breaker as closed', () => {
    expect(nextProvider(
      plan,
      [],
      new Map([[
        'sms-a',
        closed,
      ]]),
      NOW,
    )).toEqual({
      kind: 'provider',
      provider: 'sms-a',
    });
  });

  it('fails over past a provider whose breaker is open', () => {
    expect(nextProvider(
      plan,
      [],
      new Map([[
        'sms-a',
        open,
      ]]),
      NOW,
    )).toEqual({
      kind: 'provider',
      provider: 'sms-b',
    });
  });

  it('skips the provider just tried', () => {
    expect(nextProvider(
      plan,
      ['sms-a'],
      new Map(),
      NOW,
    )).toEqual({
      kind: 'provider',
      provider: 'sms-b',
    });

    expect(nextProvider(
      plan,
      [
        'sms-a',
        'sms-b',
      ],
      new Map(),
      NOW,
    )).toEqual({
      kind: 'provider',
      provider: 'sms-a',
    });
  });

  it('skips both an open provider and the one just tried', () => {
    expect(nextProvider(
      plan,
      ['sms-b'],
      new Map([[
        'sms-a',
        open,
      ]]),
      NOW,
    )).toEqual({
      kind: 'provider',
      provider: 'sms-c',
    });
  });

  it('tries the provider just tried again when it is the only one left', () => {
    const single = createRoutePlan(
      'push',
      ['push-a'],
    );

    expect(nextProvider(
      single,
      ['push-a'],
      new Map(),
      NOW,
    )).toEqual({
      kind: 'provider',
      provider: 'push-a',
    });

    expect(nextProvider(
      plan,
      ['sms-c'],
      new Map([
        [
          'sms-a',
          open,
        ],
        [
          'sms-b',
          open,
        ],
      ]),
      NOW,
    )).toEqual({
      kind: 'provider',
      provider: 'sms-c',
    });
  });

  it('returns none, and why, when every breaker is open', () => {
    const breakers = new Map([
      [
        'sms-a',
        open,
      ],
      [
        'sms-b',
        open,
      ],
      [
        'sms-c',
        open,
      ],
    ]);

    expect(nextProvider(
      plan,
      [],
      breakers,
      NOW,
    )).toEqual({
      kind: 'none',
      reason: 'all_breakers_open',
      openProviders: [
        'sms-a',
        'sms-b',
        'sms-c',
      ],
    });
  });

  it('uses a provider again once its breaker is half-open', () => {
    const breakers = new Map([
      [
        'sms-a',
        open,
      ],
      [
        'sms-b',
        open,
      ],
      [
        'sms-c',
        open,
      ],
    ]);

    expect(nextProvider(
      plan,
      [],
      breakers,
      new Date(NOW.getTime() + 30_000),
    )).toEqual({
      kind: 'provider',
      provider: 'sms-a',
    });
  });
});
