import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { BreakerOutcome, BreakerStore } from '../../src/application/ports.js';
import type { CircuitBreakerSettings, CircuitState } from '../../src/domain/circuit-breaker.js';
import { createRoutePlan, type RoutePlan } from '../../src/domain/routing.js';
import { FakeClock } from '../support/fakes.js';
import type { ContractCase } from './contract-case.js';

/** The settings every case's store is built with. */
const SETTINGS: CircuitBreakerSettings = {
  failureThreshold: 3,
  windowMs: 10_000,
  cooldownMs: 30_000,
};

/** What the contract needs from each adapter's test file. */
export interface BreakerStoreFixture {
  /** Builds a store whose breakers all have `settings`. */
  createStore: (settings: CircuitBreakerSettings) => BreakerStore;
}

/** One case's store, two providers no other case or run uses, and a fake clock to record and read at. */
interface Subject {
  store: BreakerStore;
  plan: RoutePlan;
  first: string;
  second: string;
  clock: FakeClock;
  /** Records `outcome` on `provider` at the clock's time, then moves the clock by `thenAdvanceMs`. */
  record: (provider: string, outcome: BreakerOutcome, thenAdvanceMs?: number) => Promise<void>;
  /** Reads the state of `provider`'s breaker at the clock's time. */
  stateOf: (provider: string) => Promise<CircuitState | undefined>;
  /** Reads when `provider`'s cooldown ends, in milliseconds since the clock's start, or `null`. */
  cooldownEndOf: (provider: string) => Promise<number | null | undefined>;
}

const START = new Date('2026-12-09T10:00:00.000Z');

/** Builds a case's subject; the provider names are fresh because the Redis database is shared by the run. */
function subjectOf({ createStore }: BreakerStoreFixture): Subject {
  const store = createStore(SETTINGS);
  const first = `provider_${randomUUID()}`;
  const second = `provider_${randomUUID()}`;
  const clock = new FakeClock(START);

  const plan = createRoutePlan(
    'sms',
    [
      first,
      second,
    ],
  );

  return {
    store,
    plan,
    first,
    second,
    clock,
    record: async (
      provider,
      outcome,
      thenAdvanceMs = 0,
    ) => {
      await store.record(
        provider,
        outcome,
        clock.now(),
      );

      clock.advance(thenAdvanceMs);
    },
    stateOf: async (provider) => (await store.read(plan)).get(provider)?.stateAt(clock.now()),
    cooldownEndOf: async (provider) => {
      const end = (await store.read(plan)).get(provider)?.cooldownEndsAt();

      return end === undefined || end === null ? end : end.getTime() - START.getTime();
    },
  };
}

/** Records `count` failures on `provider`, one second apart, the last one at the clock's time when it returns. */
async function failTimes(
  subject: Subject,
  provider: string,
  count: number,
): Promise<void> {
  for (let failure = 1; failure <= count; failure += 1) {
    await subject.record(
      provider,
      'failure',
      failure < count ? 1000 : 0,
    );
  }
}

/**
 * The behaviour every {@link BreakerStore} shares; each adapter's test file runs every case.
 *
 * @remarks
 * Time is a fake clock passed to every call, so the cases run the same, and instantly, on Redis.
 */
export const breakerStoreContract: readonly ContractCase<BreakerStoreFixture>[] = [
  {
    name: 'reads every provider of the plan, closed when never recorded',
    check: async (fixture) => {
      const subject = subjectOf(fixture);
      const breakers = await subject.store.read(subject.plan);

      expect([...breakers.keys()]).toEqual([
        subject.first,
        subject.second,
      ]);

      expect([...breakers.values()].map((breaker) => breaker.stateAt(subject.clock.now()))).toEqual([
        'closed',
        'closed',
      ]);

      expect(breakers.get(subject.first)?.settings).toEqual(SETTINGS);
    },
  },
  {
    name: 'stays closed below the threshold, opens at it, and refuses calls until the cooldown ends',
    check: async (fixture) => {
      const subject = subjectOf(fixture);

      await failTimes(
        subject,
        subject.first,
        2,
      );

      expect(await subject.stateOf(subject.first)).toBe('closed');

      subject.clock.advance(1000);

      await subject.record(
        subject.first,
        'failure',
      );

      expect(await subject.stateOf(subject.first)).toBe('open');
      expect(await subject.cooldownEndOf(subject.first)).toBe(2000 + 30_000);

      subject.clock.advance(29_999);
      expect(await subject.stateOf(subject.first)).toBe('open');

      subject.clock.advance(1);
      expect(await subject.stateOf(subject.first)).toBe('half_open');
    },
  },
  {
    name: 'forgets the failures that fall out of the window',
    check: async (fixture) => {
      const subject = subjectOf(fixture);

      await failTimes(
        subject,
        subject.first,
        2,
      );

      subject.clock.advance(9500);

      await subject.record(
        subject.first,
        'failure',
      );

      // The first failure, 10.5 s ago, is out of the 10 s window: two remain.
      expect(await subject.stateOf(subject.first)).toBe('closed');
      expect(await subject.cooldownEndOf(subject.first)).toBeNull();
    },
  },
  {
    name: 'counts failures, not a run of them: a success while closed keeps them',
    check: async (fixture) => {
      const subject = subjectOf(fixture);

      await subject.record(
        subject.first,
        'failure',
      );

      await subject.record(
        subject.first,
        'success',
      );

      await subject.record(
        subject.first,
        'failure',
      );

      await subject.record(
        subject.first,
        'failure',
      );

      expect(await subject.stateOf(subject.first)).toBe('open');
    },
  },
  {
    name: 'closes on a successful half-open probe, forgetting the failures',
    check: async (fixture) => {
      const subject = subjectOf(fixture);

      await failTimes(
        subject,
        subject.first,
        3,
      );

      subject.clock.advance(30_000);

      await subject.record(
        subject.first,
        'success',
      );

      expect(await subject.stateOf(subject.first)).toBe('closed');

      await subject.record(
        subject.first,
        'failure',
      );

      await subject.record(
        subject.first,
        'failure',
      );

      expect(await subject.stateOf(subject.first)).toBe('closed');
    },
  },
  {
    name: 'reopens on a failed half-open probe, for a full cooldown from the probe',
    check: async (fixture) => {
      const subject = subjectOf(fixture);

      await failTimes(
        subject,
        subject.first,
        3,
      );

      subject.clock.advance(45_000);
      expect(await subject.stateOf(subject.first)).toBe('half_open');

      await subject.record(
        subject.first,
        'failure',
      );

      expect(await subject.stateOf(subject.first)).toBe('open');
      expect(await subject.cooldownEndOf(subject.first)).toBe(2000 + 45_000 + 30_000);
    },
  },
  {
    name: 'ignores a late outcome while open: the cooldown keeps its end',
    check: async (fixture) => {
      const subject = subjectOf(fixture);

      await failTimes(
        subject,
        subject.first,
        3,
      );

      subject.clock.advance(5000);

      await subject.record(
        subject.first,
        'success',
      );

      await subject.record(
        subject.first,
        'failure',
      );

      expect(await subject.stateOf(subject.first)).toBe('open');
      expect(await subject.cooldownEndOf(subject.first)).toBe(2000 + 30_000);
    },
  },
  {
    name: 'keeps one breaker per provider',
    check: async (fixture) => {
      const subject = subjectOf(fixture);

      await failTimes(
        subject,
        subject.first,
        3,
      );

      expect(await subject.stateOf(subject.first)).toBe('open');
      expect(await subject.stateOf(subject.second)).toBe('closed');
    },
  },
];
